// Version: 6
// Регулирование насоса ТП по ΔT (подача − обратка) на штатном ПИД-движке Wiren Board.
//
// Движок: require('pid-engine.mod').PidEngine (пакет wb-scenarios) —
// P по ошибке, I с anti-windup (0..100), D по измерению с ФНЧ, мёртвая зона
// как снижение усиления до 10 %.
//
// Задача: держать заданную ΔT контура. Связь обратная — чем больше расход,
// тем меньше ΔT, поэтому штатный движок считает ошибку как «уставка − факт»
// и его выход 0..100 % означает степень ДРОССЕЛИРОВАНИЯ: 0 % = максимум
// оборотов, 100 % = минимум.
//
// v3: наружу выведена мощность насоса, а не дросселирование. Канал `output`
// теперь читается как «скорость насоса, %»: output 59 % = power 590 (середина
// шкалы), и power = output × 10 без инверсии. Внутри движка интеграл остаётся
// в прежней конвенции (дросселирование), наружу он не выходит; сигнал
// управления тождественно прежний, коэффициенты и bias 50 переобучать не надо.
//
// power пишется в VD pump-pwm-controller-<контур>, который сам публикует
// уровень и Switch в WB-MAO4 (см. pump-pwm-controller.js).
//
// Паузы (регулятор держит текущий power и не копит интеграл):
//   • ручная — канал hold;
//   • ГВС — канал gvs_hold включает учёт сухого контакта «запрос тепла бойлера»
//     (по умолчанию выключен: на линии сейчас постоянная 1, контакт не проверен);
//   • переходный процесс — резкое изменение подачи на 1 K за цикл (котёл
//     переключился на БКН или вернулся). Держим паузу 4 минуты, чтобы контур
//     вернулся, и только потом считаем снова.
//
// v4 (21.11.2026): нижний предел скорости и безопасное состояние без данных.
// Измерено на ТП 2Э: при d 8178 (power 30) и выше контур встаёт — вода стоит,
// стяжка греет обратку, подача уходит ниже обратки, и регулятор по ΔT читает
// это как «избыток расхода» и закрывает насос ещё сильнее. Отсюда:
//   • MIN_POWER — регулирование никогда не опускается ниже 10 % скорости
//     (power 100, d 7660; граница остановки d ≈ 8140, запас 1,6× по скважности);
//   • пауза (ручная, ГВС, переходный процесс, ΔT вне диапазона) держит не
//     меньше MIN_POWER: иначе, войдя в паузу с нулём, из неё не выйти;
//   • нет достоверных данных датчиков — фиксированная середина FAILSAFE_POWER
//     (50 % скорости). Раньше ставилось 0 = минимальные обороты = ровно та зона,
//     где контур останавливается, при полном отсутствии обратной связи;
//   • ручная установка power и state = 2 (стоп) не зажимаются — это сервисные
//     и аварийные режимы.
//
// v5: границы ΔT физические, а не «уставка ± 3 K». Прежний критерий при уставке
// 5 K запрещал всё ниже 2 K: при холодной подаче (котёл в минимуме модуляции,
// подача 27–28 °C, физически возможная ΔT ≤ 2 K) правило уходило в паузу
// навсегда — так контур 2Э и залип 21.11. Теперь:
//   • ΔT < 0 — горелка погасла по ПЗА или котёл ушёл на бойлер; продавливать
//     нечего, но и пауза не нужна: держим MIN_POWER, проток сохраняется;
//   • ΔT > 25 — мусор от датчика, пауза 240 с;
//   • пауза по скачку подачи сокращена 240 → 90 с: горелка по ПЗА гаснет и при
//     резком потеплении, держать 4 минуты простоя на каждом событии не нужно.
//
// v6 (28.11.2026): пороги правятся с панели.
//   • min_power и failsafe_power — каналы VD, читаются каждый цикл: граница
//     срыва у контуров разная, а на 1Э и кольце своего замера нет;
//   • failsafe зажимается снизу min_power: потеря датчиков не повод встать в
//     зону срыва протока.

var PidEngine = require('pid-engine.mod').PidEngine;

var PERIOD_SEC = 60;            // период расчёта
var MAX_STEP = 100;             // ограничение изменения power за цикл (10 % шкалы)
var TRANSIENT_K = 1.2;          // изменение подачи за 3 цикла, считаем переходным процессом
var MIN_SANE_DELTA = 0;         // ΔT ниже нуля — обратка теплее подачи, горелки нет
var MAX_SANE_DELTA = 25;        // выше — мусор датчика, а не режим
var TRANSIENT_PAUSE_SEC = 90;   // пауза после скачка подачи
var MALFORMED_PAUSE_SEC = 240;  // пауза, когда ΔT физически невозможна
var GVS_TOPIC = "wb-mr6cv3_52/Input 2";
var MIN_POWER = 100;        // нижний предел скорости: power 100 = 10 %, d 7660
var FAILSAFE_POWER = 500;   // без данных датчиков: середина шкалы, d 4700

function clamp(v, lo, hi) {
  if (v < lo) return lo;
  if (v > hi) return hi;
  return v;
}

function makeDeltaPid(name, title, deltaTopic, inletTopic, powerDevice,
                     minPower, failsafePower) {
  if (minPower === undefined) minPower = MIN_POWER;
  if (failsafePower === undefined) failsafePower = FAILSAFE_POWER;
  var deviceName = "pump-delta-pid-" + name;
  var cellEnabled = deviceName + "/enabled";
  var cellSetpoint = deviceName + "/setpoint";
  var cellKp = deviceName + "/kp";
  var cellKi = deviceName + "/ki";
  var cellKd = deviceName + "/kd";
  var cellDeadband = deviceName + "/deadband";
  var cellBias = deviceName + "/bias";
  var cellHold = deviceName + "/hold";
  var cellGvsHold = deviceName + "/gvs_hold";
  var cellGvsLevel = deviceName + "/gvs_level";
  var cellMinPower = deviceName + "/min_power";
  var cellFailsafe = deviceName + "/failsafe_power";
  var cellDelta = deviceName + "/delta";
  var cellOutput = deviceName + "/output";
  var cellPower = deviceName + "/power";
  var cellStatus = deviceName + "/status";
  var cellSensorsOk = "delta-temp-" + name + "/valid";

  defineVirtualDevice(deviceName, {
    title: title,
    cells: {
      enabled: { title: "Включено", type: "switch", value: false, readonly: false, order: 1 },
      setpoint: { title: "Уставка ΔT, K", type: "range", value: 4, min: 0, max: 10, readonly: false, order: 2 },
      kp: { title: "Kp (%% на K)", type: "range", value: 8, min: 0, max: 200, readonly: false, order: 3 },
      ki: { title: "Ki", type: "range", value: 0.02, min: 0, max: 1, readonly: false, order: 4 },
      kd: { title: "Kd", type: "range", value: 0, min: 0, max: 200, readonly: false, order: 5 },
      deadband: { title: "Мёртвая зона, K", type: "range", value: 0.3, min: 0, max: 5, readonly: false, order: 6 },
      bias: { title: "Рабочая точка (скорость), %", type: "range", value: 50, min: 0, max: 100, readonly: false, order: 7 },
      min_power: { title: "Нижний предел мощности (0…1000)", type: "range", value: MIN_POWER, min: 0, max: 1000, readonly: false, order: 7.5 },
      failsafe_power: { title: "Мощность без датчиков (0…1000)", type: "range", value: FAILSAFE_POWER, min: 0, max: 1000, readonly: false, order: 7.6 },
      hold: { title: "Пауза (ручная)", type: "switch", value: false, readonly: false, order: 8 },
      gvs_hold: { title: "Пауза по ГВС", type: "switch", value: false, readonly: false, order: 9 },
      gvs_level: { title: "Активный уровень ГВС (0/1)", type: "range", value: 1, min: 0, max: 1, readonly: false, order: 9.5 },
      delta: { title: "Текущая ΔT, K", type: "value", value: 0, readonly: true, order: 10 },
      output: { title: "Скорость насоса, %", type: "value", value: 0, readonly: true, order: 11 },
      power: { title: "Мощность насоса", type: "value", value: 0, readonly: true, order: 12 },
      status: { title: "Состояние", type: "text", value: "выключен", readonly: true, order: 13 }
    }
  });

  var powerCmdTopic = "/devices/" + powerDevice + "/controls/power/on";
  var powerStateTopic = powerDevice + "/power";  // dev[] принимает "<device>/<control>", не полный топик
  var errTopic = "/devices/" + deviceName + "/controls/power/meta/error";

  // Пороги читаются каждый цикл: измеренная граница срыва протока у контуров
  // разная (на 2Э это power 30, d 8178), и владелец должен иметь возможность
  // поднять минимум с панели, не перезаливая правило. Аргументы makeDeltaPid
  // остаются значениями по умолчанию — на случай, если канал ещё не создан.
  function minPowerNow() {
    var v = Number(dev[cellMinPower]);
    return isNaN(v) ? minPower : v;
  }

  function failsafeNow() {
    var v = Number(dev[cellFailsafe]);
    return isNaN(v) ? failsafePower : v;
  }

  var pid = new PidEngine(dev[cellKp], dev[cellKi], dev[cellKd], dev[cellDeadband]);
  var lastPower = Number(dev[powerStateTopic]) || 0;
  var wasEnabled = false;
  var inletHistory = [];
  var pauseUntil = 0;

  // null, а не "": первый setError("") должен снять retained-ошибку прошлой сессии
  var lastErr = null;

  function setError(msg) {
    if (msg === lastErr) return;
    lastErr = msg;
    publish(errTopic, msg, 2, true);
  }

  function setStatus(text) {
    if (dev[cellStatus] !== text) dev[cellStatus] = text;
  }

  function setPower(value) {
    var v = clamp(Math.round(value), 0, 1000);
    if (Math.abs(v - lastPower) < 1) return;
    publish(powerCmdTopic, String(v), 0, false);
    lastPower = v;
    dev[cellPower] = v;
  }

  // пауза не должна держать опасную скорость: если вошли в неё ниже предела — поднимаем
  function ensureMin() {
    var min = minPowerNow();
    if (lastPower < min) setPower(min);
  }

  function cycle() {
    if (!dev[cellEnabled]) {
      // выключенный регулятор насос не трогает: power остаётся под ручным управлением
      pid.reset();
      wasEnabled = false;
      inletHistory = [];
      pauseUntil = 0;
      dev[cellOutput] = 0;
      setStatus("выключен");
      return;
    }

    if (!wasEnabled) {
      // в момент включения ставим рабочую точку в интегратор: при нулевой ошибке
      // регулятор не прыгает в край шкалы, а держит середину
      pid.reset();
      // bias задаётся в конвенции скорости насоса (как и канал output), а движок
      // считает в конвенции дросселирования — переводим: 100 − speed.
      pid.integral = 100 - Number(dev[cellBias]);
      pid.lastMeasurement = null;
      wasEnabled = true;
      inletHistory = [];
      pauseUntil = 0;
    }

    var now = Date.now();
    var inlet = Number(dev[inletTopic]);
    var measurement = Number(dev[deltaTopic]);

    // Переходный процесс — не только мгновенный скачок: при переключении котла
    // на БКН подача уходит плавно (наблюдалось −0,5 K/мин в течение 2,5 минут),
    // а возвращается рывком. Поэтому сравниваем с значением 3 цикла назад.
    // inlet < 5 °C — недостоверное чтение (канал ещё не опубликован, пересоздание VD).
    if (!isNaN(inlet) && inlet > 5) {
      inletHistory.push(inlet);
      if (inletHistory.length > 4) inletHistory.shift();
      if (inletHistory.length === 4 &&
          Math.abs(inletHistory[3] - inletHistory[0]) >= TRANSIENT_K) {
        log(name + ": подача ушла за 3 мин " + inletHistory[0] + " -> " + inletHistory[3] +
            ", пауза " + TRANSIENT_PAUSE_SEC + " с");
        pauseUntil = now + TRANSIENT_PAUSE_SEC * 1000;
        inletHistory = [inlet];
      }
    }

    if (dev[cellHold]) {
      ensureMin();
      setStatus("пауза: вручную");
      pid.lastMeasurement = null;   // иначе D на выходе из паузы считает скачок из старой точки
      return;
    }
    // ГВС: при включённом учёте недоступный топик (NaN) трактуем как «сигнал есть»
    // — без него нельзя доказать, что бойлер не греется, а гнать контур вслепую хуже паузы.
    if (dev[cellGvsHold]) {
      var gvsRaw = Number(dev[GVS_TOPIC]);
      if (isNaN(gvsRaw) || gvsRaw === Number(dev[cellGvsLevel])) {
        ensureMin();
        setStatus(isNaN(gvsRaw) ? "пауза: ГВС (нет сигнала)" : "пауза: ГВС");
        pid.lastMeasurement = null;
        return;
      }
    }
    if (now < pauseUntil) {
      ensureMin();
      setStatus("пауза: переходный процесс");
      pid.lastMeasurement = null;
      return;
    }
    // Отрицательная ΔT — это не застой при тёплой подаче, а погасшая горелка:
    // по истории контура 2Э (331 мин из 2774 за 19–21.11) всякий раз совпадала
    // с подачей 25,7–28,5 °C. Продавливать нечего, но и пауза не нужна —
    // держим минимум, чтобы проток не прекращался.
    if (!isNaN(measurement) && measurement < MIN_SANE_DELTA) {
      ensureMin();
      setStatus("ΔT ниже нуля — держим минимум");
      pid.lastMeasurement = null;
      return;
    }
    if (!isNaN(measurement) && measurement > MAX_SANE_DELTA) {
      log(name + ": ΔT " + measurement + " — мусор датчика, пауза");
      pauseUntil = now + MALFORMED_PAUSE_SEC * 1000;
      ensureMin();
      setStatus("пауза: ΔT вне физического диапазона");
      pid.lastMeasurement = null;
      return;
    }

    // Достоверность: delta-temp держит флаг valid. Ячейка delta при отвале датчика
    // замирает на последнем значении, поэтому одной проверки на NaN недостаточно.
    // !== true, а не === false: отсутствующий канал (переименование VD, порядок
    // загрузки) не должен читаться как «данные достоверны» — это fail-closed
    if (dev[cellSensorsOk] !== true || isNaN(measurement) || typeof dev[deltaTopic] !== "number") {
      setError("r");
      // следующая итерация пройдёт блок !wasEnabled: он сам сделает pid.reset()
      // и загрузит bias, поэтому отдельный reset здесь не нужен
      wasEnabled = false;
      // failsafe тоже не опускается ниже предела: владелец может задать его
      // меньше min_power с панели, а потеря датчиков — не повод встать в зону срыва
      var safe = Math.max(failsafeNow(), minPowerNow());
      dev[cellOutput] = Math.round(safe / 10);
      setPower(safe);
      setStatus("нет данных датчиков — насос на безопасной скорости");
      return;
    }
    setError("");

    pid.kp = dev[cellKp];
    pid.ki = dev[cellKi];
    pid.kd = dev[cellKd];
    pid.deadband = dev[cellDeadband];

    var rawOut = pid.compute(dev[cellSetpoint], measurement, PERIOD_SEC);  // 0..100, где 100 = минимум оборотов
    var out = 100 - rawOut;                                               // наружу: скорость насоса, 0..100 %
    var target = out * 10;                                                // power = скорость × 10, без инверсии

    // ограничение скорости: не более MAX_STEP за цикл
    if (target > lastPower + MAX_STEP) target = lastPower + MAX_STEP;
    if (target < lastPower - MAX_STEP) target = lastPower - MAX_STEP;
    var min = minPowerNow();
    if (target < min) target = min;   // ниже — контур встаёт

    dev[cellDelta] = measurement;
    dev[cellOutput] = Math.round(out * 10) / 10;
    setPower(target);
    setStatus("работа");
  }

  setInterval(cycle, PERIOD_SEC * 1000);
  cycle();
}

makeDeltaPid("underfloor-1", "ПИД насоса ТП 1Э (по ΔT)",
  "delta-temp-underfloor-1/delta", "wb-ms_203/External Sensor 1",
  "pump-pwm-controller-underfloor-heating-1");
makeDeltaPid("underfloor-2", "ПИД насоса ТП 2Э (по ΔT)",
  "delta-temp-underfloor-2/delta", "wb-ms_25/External Sensor 1",
  "pump-pwm-controller-underfloor-heating-2");