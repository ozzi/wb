#!/usr/bin/env node
// Проверка тарифных зон rules/office-tariff-window.js без контроллера.
//
// Запуск: node tests/office-tariff-window.test.js
// Зависимостей нет: assert встроен в Node, глобалы wb-rules подменяются
// заглушками до require(), иначе правило упадёт на defineVirtualDevice.
//
// Зоны — трёхзонный тариф, согласованный с владельцем:
//   пик      08:00-11:00, 20:00-22:00
//   полупик  07:00-08:00, 11:00-20:00, 22:00-23:00
//   ночь     23:00-07:00
// Поменялись границы — меняется расчёт, и тест падает осознанно.
//
// С v3 правило двухканальное (офис и курятник): проверяем обе ветки —
// офис целиком повторяет прежние ожидания, курятник добавляется отдельным блоком.

var assert = require("assert");
var path = require("path");

var dev = {};
global.dev = dev;
global.defineVirtualDevice = function (name, cfg) { dev["__def_" + name] = cfg; };
global.defineRule = function () {};
global.cron = function () { return function () {}; };
global.setInterval = function () { return 0; };
global.setTimeout = function () { return 0; };
global.log = { info: function () {}, warning: function () {}, error: function () {} };

var RULE = path.join(__dirname, "..", "rules", "office-tariff-window.js");
var m = require(RULE);

var OFFICE = "wbsc_office2";
var OFFICE_VD = "office-tariff-window";
var HENHOUSE = "wbsc_henhouse2";
var HENHOUSE_VD = "henhouse-tariff-window";

var failures = 0;
function check(name, fn) {
  try { fn(); console.log("  ok   " + name); }
  catch (e) { failures++; console.log("  FAIL " + name + "\n       " + e.message); }
}
function zone(hhmm) {
  var p = hhmm.split(":");
  return m.zoneAt(parseInt(p[0], 10) * 60 + parseInt(p[1], 10));
}

console.log("Тарифные зоны:");

check("07:00 — полупик (начало полупика)", function () {
  assert.strictEqual(zone("07:00"), "полупик");
});
check("07:59 — полупик", function () {
  assert.strictEqual(zone("07:59"), "полупик");
});
check("08:00 — пик (начало пика)", function () {
  assert.strictEqual(zone("08:00"), "пик");
});
check("10:59 — пик", function () {
  assert.strictEqual(zone("10:59"), "пик");
});
check("11:00 — полупик (конец пика)", function () {
  assert.strictEqual(zone("11:00"), "полупик");
});
check("19:59 — полупик", function () {
  assert.strictEqual(zone("19:59"), "полупик");
});
check("20:00 — пик (вечерний)", function () {
  assert.strictEqual(zone("20:00"), "пик");
});
check("21:59 — пик", function () {
  assert.strictEqual(zone("21:59"), "пик");
});
check("22:00 — полупик (конец вечернего пика)", function () {
  assert.strictEqual(zone("22:00"), "полупик");
});
check("22:59 — полупик", function () {
  assert.strictEqual(zone("22:59"), "полупик");
});
check("23:00 — ночь (начало ночи)", function () {
  assert.strictEqual(zone("23:00"), "ночь");
});
check("00:00 — ночь", function () {
  assert.strictEqual(zone("00:00"), "ночь");
});
check("06:59 — ночь (конец ночи)", function () {
  assert.strictEqual(zone("06:59"), "ночь");
});

console.log("Следующее переключение:");

check("в пике 08:30 — ближайшая граница 11:00, уставка возвращается", function () {
  var n = m.nextSwitch(8 * 60 + 30);
  assert.strictEqual(n.minutes, 11 * 60);
  assert.strictEqual(n.back, true);
  assert.strictEqual(n.backNow, false);
});
check("в полупике 19:00 — ближайшая граница 20:00, уставка понижается", function () {
  var n = m.nextSwitch(19 * 60);
  assert.strictEqual(n.minutes, 20 * 60);
  assert.strictEqual(n.back, false);
  assert.strictEqual(n.backNow, true);
});
check("в полупике 22:30 — граница завтра 08:00, уставка понижается", function () {
  var n = m.nextSwitch(22 * 60 + 30);
  assert.strictEqual(n.minutes, 8 * 60 + 1440);
  assert.strictEqual(n.back, false);
  assert.strictEqual(n.tomorrow, true);
});
check("в ночи 23:30 — граница завтра 08:00", function () {
  var n = m.nextSwitch(23 * 60 + 30);
  assert.strictEqual(n.minutes, 8 * 60 + 1440);
  assert.strictEqual(n.tomorrow, true);
});

console.log("Длительность пика за сутки:");

check("суммарно 5 часов пика (300 мин)", function () {
  var total = 0;
  for (var i = 0; i < m.PEAK.length; i++) {
    total += m.PEAK[i][1] - m.PEAK[i][0];
  }
  assert.strictEqual(total, 300);
});

console.log("Уставка в пике:");

check("офис: пик без ручной правки — защитные 5 °C", function () {
  assert.strictEqual(m.setpointFor("пик", 10, false, 5), 5);
});
check("офис: пик после ручной правки — базовая уставка", function () {
  assert.strictEqual(m.setpointFor("пик", 10, true, 5), 10);
});
check("офис: полупик — базовая уставка", function () {
  assert.strictEqual(m.setpointFor("полупик", 10, false, 5), 10);
});
check("офис: ночь — базовая уставка, даже если она не 10", function () {
  assert.strictEqual(m.setpointFor("ночь", 12, false, 5), 12);
});
check("курятник: пик — защитные 8 °C, а не 5", function () {
  assert.strictEqual(m.setpointFor("пик", 13, false, 8), 8);
});
check("курятник: пик после ручной правки — базовая уставка", function () {
  assert.strictEqual(m.setpointFor("пик", 13, true, 8), 13);
});
check("курятник: днём вне пика — 13 °C, не защитные 8", function () {
  assert.strictEqual(m.setpointFor("полупик", 13, false, 8), 13);
});

console.log("Окно ручной правки:");

check("09:30 — утреннее окно с датой", function () {
  assert.strictEqual(m.peakWindowKey(9 * 60 + 30, "2026-11-29"), "2026-11-29#08:00");
});
check("21:00 — вечернее окно с датой", function () {
  assert.strictEqual(m.peakWindowKey(21 * 60, "2026-11-29"), "2026-11-29#20:00");
});
check("12:00 — вне пика, окна нет", function () {
  assert.strictEqual(m.peakWindowKey(12 * 60, "2026-11-29"), "");
});

console.log("Базовая уставка из ячейки:");

check("пустая ячейка — резерв офиса 10 °C", function () {
  assert.strictEqual(m.baseOrDefault("", 10), 10);
});
check("пустая ячейка — резерв курятника 13 °C", function () {
  assert.strictEqual(m.baseOrDefault("", 13), 13);
});
check("ноль — резерв (0 уставкой быть не может)", function () {
  assert.strictEqual(m.baseOrDefault("0", 10), 10);
});
check("мусор — резерв", function () {
  assert.strictEqual(m.baseOrDefault("нет", 13), 13);
});
check("записанное значение читается", function () {
  assert.strictEqual(m.baseOrDefault("12.5", 10), 12.5);
});

console.log("Конфигурация помещений:");

check("в правиле ровно два помещения: офис и курятник", function () {
  assert.strictEqual(m.CFG.zones.length, 2);
  assert.strictEqual(m.CFG.zones[0].key, "office");
  assert.strictEqual(m.CFG.zones[1].key, "henhouse");
});
check("VD офиса и ячейки совпадают с прежними именами", function () {
  var z = m.CFG.zones[0];
  assert.strictEqual(z.dev, OFFICE_VD);
  assert.strictEqual(z.vd, OFFICE);
  assert.strictEqual(z.peakSetpoint, 5);
  assert.ok(dev["__def_" + OFFICE_VD], "VD офиса не объявлен");
});
check("курятник — свой VD и защитные 8 °C", function () {
  var z = m.CFG.zones[1];
  assert.strictEqual(z.dev, HENHOUSE_VD);
  assert.strictEqual(z.vd, HENHOUSE);
  assert.strictEqual(z.peakSetpoint, 8);
  assert.ok(dev["__def_" + HENHOUSE_VD], "VD курятника не объявлен");
});
check("у VD курятника те же 11 ячеек, что у офиса", function () {
  var o = Object.keys(dev["__def_" + OFFICE_VD].cells).sort();
  var h = Object.keys(dev["__def_" + HENHOUSE_VD].cells).sort();
  assert.deepStrictEqual(h, o);
});

console.log("Поведение tick():");

// Управляемые часы: подменяем Date.now, чтобы проверять пик и полупик
// без ожидания реального времени.
var realNow = Date.now;
function setClock(hhmm) {
  var parts = hhmm.split(":");
  var hh = parseInt(parts[0], 10) - 4;          // Самара, UTC+4
  var ms = Date.UTC(2026, 10, 29, hh, parseInt(parts[1], 10), 0);
  Date.now = function () { return ms; };
}
function reset() {
  var k;
  for (k in dev) { delete dev[k]; }
  // После запуска правила объявленные им VD уже на шине со значениями по
  // умолчанию (enabled = 1 и т.д.). Восстанавливаем их, как в жизни.
  for (k in m.states) {
    dev[m.CFG.zones.filter(function (z) { return z.key === k; })[0].dev + "/enabled"] = true;
    dev[m.CFG.zones.filter(function (z) { return z.key === k; })[0].dev + "/manual"] = false;
  }
  var keys = Object.keys(m.states);
  for (var i = 0; i < keys.length; i++) {
    m.states[keys[i]].lastSetpoint = undefined;
    m.states[keys[i]].lastWritten = undefined;
    m.states[keys[i]].lastReason = "";
    m.states[keys[i]].noScenario = false;
  }
}

// Обычный цикл: день — база, пик — защитная, после пика — снова база.
reset();
setClock("12:00");
dev[OFFICE + "/target_temperature"] = 10;
dev[HENHOUSE + "/target_temperature"] = 13;
m.tick();
check("днём правило запоминает базу и уставки не трогает", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "10");
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 10);
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 13);
});

setClock("09:00");
m.tick();
check("в пике офис держит 5, курятник — 8", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 5);
  assert.strictEqual(dev[OFFICE_VD + "/setpoint_now"], "5");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 8);
  assert.strictEqual(dev[HENHOUSE_VD + "/setpoint_now"], "8");
  assert.strictEqual(dev[HENHOUSE_VD + "/reason"], "пик тарифа: уставка 8 °C");
});
check("базы в пике не перезаписываются", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "10");
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
});

dev[OFFICE + "/target_temperature"] = 12;
dev[HENHOUSE + "/target_temperature"] = 14;
m.tick();
check("ручную правку в пике не затирает — каждое помещение своё", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 12);
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "12");
  assert.strictEqual(dev[OFFICE_VD + "/peak_yield"], "2026-11-29#08:00");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 14);
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "14");
  assert.strictEqual(dev[HENHOUSE_VD + "/peak_yield"], "2026-11-29#08:00");
});

dev[OFFICE + "/target_temperature"] = 18;
m.tick();
check("повторную правку в том же окне тоже не затирает", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 18);
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "18");
});

setClock("12:00");
m.tick();
check("после окна держится новая база у обоих", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 18);
  assert.strictEqual(dev[OFFICE_VD + "/peak_yield"], "");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 14);
  assert.strictEqual(dev[HENHOUSE_VD + "/peak_yield"], "");
});

// Первый запуск правила пришёлся на пик, база ещё не записана.
reset();
setClock("21:00");
dev[OFFICE + "/target_temperature"] = 15;
dev[HENHOUSE + "/target_temperature"] = 11;
m.tick();
check("первый запуск в пике не затирает уставки владельца", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 15);
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "15");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 11);
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "11");
});

// Рестарт правила: память пуста, база лежит в ячейке, на канале защитная
// уставка от прошлого окна. Старт пришёлся на полупик — база не теряется.
reset();
setClock("12:00");
dev[OFFICE + "/target_temperature"] = 5;
dev[HENHOUSE + "/target_temperature"] = 8;
m.tick();
dev[OFFICE + "/target_temperature"] = 10;
dev[HENHOUSE + "/target_temperature"] = 13;
m.tick();
check("старт в полупике: защитную уставку без памяти не записываем базой", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "10");
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
});
setClock("21:00");
dev[OFFICE + "/target_temperature"] = 10;
dev[HENHOUSE + "/target_temperature"] = 13;
m.tick();
m.tick();
check("тик в пике не портит базу, даже если помнит защитное значение", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "10");
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
});
check("в пике база остаётся, защитные уставки базой не становятся", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], "10");
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
  assert.ok(!dev[OFFICE_VD + "/peak_yield"]);
  assert.ok(!dev[HENHOUSE_VD + "/peak_yield"]);
});
setClock("12:00");
// Меньше 30 с с последнего изменения: правило ещё помнит прежнюю уставку и
// честно считает защитную на канале своей записью. Дальше — обычный цикл.
m.tick();
m.tick();
check("после пика возвращаются резервы 10 и 13, а не защитные", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 10);
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 13);
});

// Замечание ревью: 8 °C — рабочая уставка курятника, её можно держать постоянно.
reset();
setClock("12:00");
dev[OFFICE + "/rule_enabled"] = 1;
dev[HENHOUSE + "/rule_enabled"] = 1;
dev[OFFICE + "/target_temperature"] = 10;
dev[HENHOUSE + "/target_temperature"] = 13;
m.tick();
m.states.office.lastWritten = undefined;     // правило само защитную не ставило
m.states.henhouse.lastWritten = undefined;
dev[OFFICE + "/target_temperature"] = 5;
dev[HENHOUSE + "/target_temperature"] = 8;
m.tick();
check("8 °C, выставленные человеком вне пика, становятся базой курятника", function () {
  // Рестарт правила: память пуста, база лежит в ячейке (13),
  // в канале владелец выставил 8 °C — это его постоянная уставка.
  // Свежий сценарий: человек выставляет 8 °C при пустой ячейке базы.
  dev[HENHOUSE_VD + "/base_setpoint"] = "";
  m.states.henhouse.lastSetpoint = undefined;
  m.states.henhouse.lastWritten = undefined;
  dev[HENHOUSE + "/target_temperature"] = 8;
  dev[OFFICE + "/target_temperature"] = 10;
  m.tick();
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "8");
});
dev[HENHOUSE + "/target_temperature"] = 8;
m.tick();
check("правило не перезаписывает постоянные 8 °C своей базой", function () {
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 8);
});
setClock("09:00");
m.tick();
check("в пике уставка 8 °C считается равной защитной и остаётся", function () {
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 8);
  assert.strictEqual(dev[HENHOUSE_VD + "/reason"], "пик тарифа: уставка 8 °C");
});
setClock("12:00");
m.tick();
check("после пика база 8 °C возвращается, а не 13", function () {
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 8);
});

// Сценарий выключен снаружи (руками, сторож в тормозе): правило не пишет
// в него и честно говорит об этом в витрине.
reset();
setClock("12:00");
dev[OFFICE + "/rule_enabled"] = 1;
dev[HENHOUSE + "/rule_enabled"] = 0;
dev[OFFICE + "/target_temperature"] = 10;
dev[HENHOUSE + "/target_temperature"] = 13;
m.tick();
check("выключенный сценарий: витрина говорит правду, уставка не пишется", function () {
  assert.strictEqual(dev[HENHOUSE_VD + "/reason"],
    "сценарий wbsc_henhouse2 выключен (rule_enabled = 0)");
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 13);
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 10);
});
dev[HENHOUSE + "/rule_enabled"] = 1;
m.tick();
check("сценарий снова включён: управление возобновляется", function () {
  assert.strictEqual(dev[HENHOUSE_VD + "/reason"], "полупик: уставка по термостату");
});

// Пустая или нулевая уставка сценария — не значение.
reset();
setClock("12:00");
dev[OFFICE + "/target_temperature"] = "";
dev[HENHOUSE + "/target_temperature"] = "";
m.tick();
check("пустая уставка не пишется как база", function () {
  assert.strictEqual(dev[OFFICE_VD + "/base_setpoint"], undefined);
  assert.strictEqual(dev[OFFICE + "/target_temperature"], "");
  assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], undefined);
  assert.strictEqual(dev[HENHOUSE + "/target_temperature"], "");
});

// Пропал канал одного помещения: второе должно продолжать работать.
// Сначала полупик (база запоминается), затем пик — иначе первый же тик
// в пике без базы честно считает уставку новой базой (см. ветку выше).
reset();
setClock("12:00");
dev[OFFICE + "/target_temperature"] = 10;
m.tick();
setClock("09:00");
m.tick();
check("нет канала курятника — офис всё равно переходит в пик", function () {
  assert.strictEqual(dev[OFFICE + "/target_temperature"], 5);
  assert.strictEqual(m.states.henhouse.noScenario, true);
});
check("канал курятника вернулся — правило берёт его базу, пик не путает с ручным",
  function () {
    dev[HENHOUSE + "/target_temperature"] = 13;
    m.tick();                    // первый тик после возврата канала
    m.tick();                    // дальше обычный цикл в пике
    assert.strictEqual(m.states.henhouse.noScenario, false);
    assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
    assert.strictEqual(dev[HENHOUSE + "/target_temperature"], 13);
    setClock("12:00");
    m.tick();
    assert.strictEqual(dev[HENHOUSE_VD + "/base_setpoint"], "13");
  });

Date.now = realNow;

if (failures > 0) {
  console.log("\n" + failures + " проверок провалено");
  process.exit(1);
}
console.log("\nвсе проверки пройдены");
