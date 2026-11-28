// Version: 1
// Сторож резерва: перевод насосов отопления в минимально безопасный режим,
// когда дом живёт от батареи и SOC опустился ниже порога.
//
// Зачем. На резерве сидят котёл, три насоса ТП, сервер, WB и скважина; медиана
// нагрузки 236 Вт, автономия от 100 % до 10 % SOC — около 25 ч. Насосы ТП вместе
// берут до 151 Вт, то есть больше половины медианной нагрузки. Снижение оборотов
// до минимально безопасного уровня отдаёт примерно 130 Вт запаса, не выключая
// отопление: дом при +22 °C остывает медленно, а проток в контурах сохраняется.
//
// Что НЕ делает: не останавливает насосы, не трогает котёл, скважину и септик.
// Остановка насоса — это отсутствие протока и застойная вода в стяжке; при
// разряде батареи это хуже, чем медленная циркуляция.
//
// Минимально безопасная скорость. У ZOTA EcoRING III (все три насоса — одна
// серия) срыв протока измерен на ТП 2Э: d = 8178, что соответствует power ≈ 30.
// Ниже этого насос останавливается, хотя формально «регулируется». Поэтому
// рабочий минимум — power 100 (d 7660), с запасом 34 % от границы срыва.
// Граница измерена только на 2Э. У 1Э насос мощнее по напору (25/75 против
// 25/70), поэтому тот же минимум принят в первом приближении — своего замера
// на 1Э нет. Кольцо — отдельный случай: гидросопротивления у него нет, срыв
// протока не наступает, и минимум для него — 0 (d 8400).
//
// Приоритеты:
//   1) вернулась сеть — снять ограничение немедленно, независимо от SOC;
//   2) SOC ниже порога И дом на батарее — держать минимум;
//   3) данных Victron нет — ничего не менять (fail-open: отопление важнее).
//
// Совместимость: wb-rules, движок Duktape (ES5), без let/const и стрелок.

var VICTRON = "victron-venus";
var SOC_TOPIC = VICTRON + "/battery-soc";
var SOURCE_TOPIC = VICTRON + "/ac-input-source";
var STATE_TOPIC = VICTRON + "/battery-state";

// Значение /Ac/ActiveIn/Source, когда внешнего входа нет: инвертор кормит дом
// от батареи (1 = сеть, 2 = генератор, 3 = береговое питание, 240 = нет входа).
var SOURCE_NO_AC = 240;
var SOURCE_GRID = 1;
var SOURCE_GENERATOR = 2;
var SOURCE_SHORE = 3;

// Состояние батареи (регистр 844): 0 покой, 1 заряд, 2 разряд.
var BATTERY_CHARGING = 1;

// Значения по умолчанию живут в одном месте: и в ячейке, и в fallback.
var DEFAULT_MIN_POWER = 100;
var DEFAULT_SOC_THRESHOLD = 50;

// Гистерезис выхода: обратно в норму не на самом пороге, иначе при колебаниях
// SOC вокруг 50 % насосы будут дёргаться туда-обратно каждую минуту.
var SOC_HYSTERESIS = 5;

// Насосы: два под ПИД (2Э и 1Э), кольцо — ручная уставка power.
//
// floor: собственная минимально безопасная скорость. null — брать из канала
// min_power (контуры ТП: power 100 = d 7660, граница срыва d 8178). Кольцо
// считается нулём: у него нет гидросопротивления, срыв протока не наступает,
// и power 0 (d 8400, минимальные обороты) для него и есть минимум. Гнать его
// к 100 значило бы не экономить, а разгонять.
var PUMPS = [
  { name: "underfloor-heating-2", pidLoop: "underfloor-2", floor: null },
  { name: "underfloor-heating-1", pidLoop: "underfloor-1", floor: null },
  { name: "primary-ring", pidLoop: null, floor: 0 }
];

var deviceName = "battery-reserve-guard";

defineVirtualDevice(deviceName, {
  title: "Сторож резерва",
  cells: {
    enabled: { title: "Включено", type: "switch", value: true, readonly: false, order: 1 },
    soc_threshold: { title: "Порог SOC, %", type: "range", value: DEFAULT_SOC_THRESHOLD, min: 10, max: 90, readonly: false, order: 2 },
    min_power: { title: "Минимум для насосов ТП (0…1000)", type: "range", value: DEFAULT_MIN_POWER, min: 0, max: 1000, readonly: false, order: 3 },
    mode: {
      title: "Режим",
      type: "value",
      value: 0,
      readonly: true,
      order: 4,
      enum: {
        0: { en: "Normal", ru: "Норма" },
        1: { en: "Economy", ru: "Экономия" },
        2: { en: "No data", ru: "Нет данных Victron" },
        3: { en: "On battery", ru: "На резерве" }
      }
    },
    soc: { title: "SOC, %", type: "value", value: -1, readonly: true, order: 5 },
    on_battery: { title: "Питание от батареи", type: "switch", value: false, readonly: true, order: 6 },
    reason: { title: "Причина", type: "text", value: "", readonly: true, order: 7 },
    transitions: { title: "Переходов за сессию", type: "value", value: 0, readonly: true, order: 8 }
  }
});

var cellEnabled = deviceName + "/enabled";
var cellThreshold = deviceName + "/soc_threshold";
var cellMinPower = deviceName + "/min_power";
var cellMode = deviceName + "/mode";
var cellSoc = deviceName + "/soc";
var cellOnBattery = deviceName + "/on_battery";
var cellReason = deviceName + "/reason";
var cellTransitions = deviceName + "/transitions";

// Состояние до входа в экономию, чтобы вернуть его при выходе.
var saved = {
  active: false,
  ringPower: null,
  // кольцо уже переведено на минимум; до этого уставка ещё не поймана
  ringLimited: false
};
var transitions = 0;

function num(value) {
  var n = Number(value);
  return isNaN(n) ? null : n;
}

function setCell(cell, value) {
  if (dev[cell] !== value) dev[cell] = value;
}

// Чужой VD пишется через /on: публикация в сам топик канала брокером
// принимается молча и не применяется (грабли от 17.11.2026).
function writeCell(cell, value) {
  if (dev[cell] === value) return;
  var cut = cell.lastIndexOf("/");
  publish("/devices/" + cell.substring(0, cut) + "/controls/" +
          cell.substring(cut + 1) + "/on", String(value), 0, false);
}

function pumpPowerCell(name) {
  return "pump-pwm-controller-" + name + "/power";
}

function pidHoldCell(loop) {
  return "pump-delta-pid-" + loop + "/hold";
}

// true — держим минимум; false — отпускаем в штатный режим
function setEconomy(active, reason) {
  var pumps = PUMPS;
  var minPower = num(dev[cellMinPower]);

  if (minPower === null) minPower = DEFAULT_MIN_POWER;

  for (var i = 0; i < pumps.length; i++) {
    var pump = pumps[i];
    var powerCell = pumpPowerCell(pump.name);
    var floor = (pump.floor === null || pump.floor === undefined) ? minPower : pump.floor;

    if (active) {
      // ПИД пишет power каждую минуту, поэтому сначала пауза, потом уставка:
      // иначе регулятор перезапишет минимум своей рабочей точкой.
      if (pump.pidLoop !== null) writeCell(pidHoldCell(pump.pidLoop), true);

      // Кольцо без регулятора: прежнюю уставку запоминаем перед первой
      // записью. На старте WB правила грузятся по алфавиту, и канала насоса
      // может ещё не быть — тогда не пишем, а пробуем в следующем цикле,
      // иначе возвращать будет некуда.
      if (pump.pidLoop === null && !saved.ringLimited) {
        var ringNow = num(dev[powerCell]);
        if (ringNow === null) continue;
        saved.ringPower = ringNow;
        saved.ringLimited = true;
      }

      writeCell(powerCell, floor);
    } else {
      if (pump.pidLoop !== null) {
        writeCell(pidHoldCell(pump.pidLoop), false);
      } else if (saved.ringLimited && saved.ringPower !== null) {
        writeCell(powerCell, saved.ringPower);
      }
    }
  }

  if (active !== saved.active) {
    transitions = transitions + 1;
    setCell(cellTransitions, transitions);
    log("battery-reserve-guard: " + (active ? "экономия" : "норма") +
        " (" + reason + "), переход " + transitions);
    saved.active = active;
    if (!active) {
      saved.ringPower = null;
      saved.ringLimited = false;
    }
  }
}

// Отказ связи с Venus драйвер отдаёт не пропажей канала, а error_value из
// шаблона (0xFFFF): канал остаётся на месте, в нём мусор. Поэтому проверяем
// диапазон, а не только «канала нет».
function validSoc(value) {
  return value !== null && value >= 0 && value <= 100;
}

function validSource(value) {
  return value === SOURCE_GRID || value === SOURCE_GENERATOR ||
         value === SOURCE_SHORE || value === SOURCE_NO_AC;
}

function update() {
  var soc = num(dev[SOC_TOPIC]);
  var source = num(dev[SOURCE_TOPIC]);
  var batteryState = num(dev[STATE_TOPIC]);

  if (!validSoc(soc)) soc = null;
  if (!validSource(source)) source = null;

  setCell(cellSoc, soc === null ? -1 : soc);

  if (!dev[cellEnabled]) {
    setCell(cellMode, 0);
    setCell(cellOnBattery, false);
    setCell(cellReason, "выключено");
    if (saved.active) setEconomy(false, "сторож выключен");
    return;
  }

  // Нет канала SOC или источника — Victron не отвечает. Ничего не меняем:
  // отопление важнее экономии, а слепое ограничение может застудить дом.
  if (soc === null || source === null) {
    setCell(cellMode, 2);
    setCell(cellOnBattery, false);
    setCell(cellReason, "нет данных Victron");
    if (saved.active) setEconomy(false, "пропали данные Victron");
    return;
  }

  var onBattery = (source === SOURCE_NO_AC);
  setCell(cellOnBattery, onBattery);

  if (!onBattery) {
    setCell(cellMode, 0);
    setCell(cellReason, "сеть" + (batteryState === BATTERY_CHARGING ? ", батарея заряжается" : ""));
    if (saved.active) setEconomy(false, "вернулась сеть");
    return;
  }

  var threshold = num(dev[cellThreshold]);
  if (threshold === null) threshold = DEFAULT_SOC_THRESHOLD;

  // Вход на пороге, выход — на пороге плюс гистерезис: иначе колебания SOC
  // вокруг одного значения дёргают насосы каждую минуту.
  if (!saved.active && soc < threshold) {
    setCell(cellMode, 1);
    setCell(cellReason, "батарея " + soc + " %, порог " + threshold + " %");
    setEconomy(true, "батарея " + soc + " % < " + threshold + " %");
    return;
  }

  if (saved.active && soc < threshold + SOC_HYSTERESIS) {
    setCell(cellMode, 1);
    setCell(cellReason, "батарея " + soc + " %, держим минимум");
    setEconomy(true, "батарея " + soc + " %, держим минимум");
    return;
  }

  setCell(cellMode, 3);
  setCell(cellReason, "батарея " + soc + " %, ограничение снято");
  if (saved.active) setEconomy(false, "SOC вышел за порог");
}

defineRule("battery-reserve-guard-soc", {
  whenChanged: [SOC_TOPIC, SOURCE_TOPIC, cellEnabled, cellThreshold, cellMinPower],
  then: update
});

// Раз в минуту — страховка: SOC публикуется только при изменении, а при
// стабильной батарее событий не будет. Вывод детерминирован, лишних записей нет.
defineRule("battery-reserve-guard-tick", {
  when: cron("*/1 * * * *"),
  then: update
});

update();

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    update: update,
    setEconomy: setEconomy,
    PUMPS: PUMPS,
    SOURCE_NO_AC: SOURCE_NO_AC,
    state: saved,
    setTransitions: function (v) { transitions = v; }
  };
}
