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
// Граница измерена только на 2Э; 1Э и кольцо — та же модель, поэтому порог общий.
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

// Насосы: два под ПИД (2Э и 1Э), кольцо — ручная уставка power.
var PUMPS = [
  { name: "underfloor-heating-2", pidLoop: "underfloor-2" },
  { name: "underfloor-heating-1", pidLoop: "underfloor-1" },
  { name: "primary-ring", pidLoop: null }
];

var deviceName = "battery-reserve-guard";

defineVirtualDevice(deviceName, {
  title: "Сторож резерва",
  cells: {
    enabled: { title: "Включено", type: "switch", value: true, readonly: false, order: 1 },
    soc_threshold: { title: "Порог SOC, %", type: "range", value: 50, min: 10, max: 90, readonly: false, order: 2 },
    min_power: { title: "Минимальная скорость насосов, 0…1000", type: "range", value: 100, min: 0, max: 1000, readonly: false, order: 3 },
    mode: {
      title: "Режим",
      type: "value",
      value: 0,
      readonly: true,
      order: 4,
      enum: {
        0: { en: "Normal", ru: "Норма" },
        1: { en: "Economy", ru: "Экономия" },
        2: { en: "No data", ru: "Нет данных Victron" }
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
  ringPower: null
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

  if (active && minPower === null) minPower = 100;

  for (var i = 0; i < pumps.length; i++) {
    var pump = pumps[i];
    var powerCell = pumpPowerCell(pump.name);

    if (active) {
      if (!saved.active && pump.pidLoop === null) {
        saved.ringPower = num(dev[powerCell]);
      }
      // ПИД пишет power каждую минуту, поэтому сначала пауза, потом уставка:
      // иначе регулятор перезапишет минимум своей рабочей точкой.
      if (pump.pidLoop !== null) writeCell(pidHoldCell(pump.pidLoop), true);
      writeCell(powerCell, minPower);
    } else {
      if (pump.pidLoop !== null) {
        writeCell(pidHoldCell(pump.pidLoop), false);
      } else if (saved.ringPower !== null) {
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
    if (!active) saved.ringPower = null;
  }
}

function update() {
  var soc = num(dev[SOC_TOPIC]);
  var source = num(dev[SOURCE_TOPIC]);
  var batteryState = num(dev[STATE_TOPIC]);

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
    setCell(cellReason, "сеть" + (batteryState === 1 ? ", батарея заряжается" : ""));
    if (saved.active) setEconomy(false, "вернулась сеть");
    return;
  }

  var threshold = num(dev[cellThreshold]);
  if (threshold === null) threshold = 50;

  if (soc < threshold) {
    setCell(cellMode, 1);
    setCell(cellReason, "батарея " + soc + " %, порог " + threshold + " %");
    setEconomy(true, "батарея " + soc + " % < " + threshold + " %");
  } else {
    setCell(cellMode, 1);
    setCell(cellReason, "батарея " + soc + " %, ещё не порог");
    // Порог пересечён вверх, но сеть не вернулась — снимаем ограничение и
    // снова отдаём насосы регулятору: запас восстановился.
    if (saved.active) setEconomy(false, "SOC вышел за порог");
  }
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
