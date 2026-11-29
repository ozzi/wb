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

var assert = require("assert");
var path = require("path");

var dev = {};
global.dev = dev;
global.defineVirtualDevice = function (name, cfg) { dev["__def_" + name] = cfg; };
global.defineRule = function () {};
global.cron = function () { return function () {}; };
global.setInterval = function () { return 0; };
global.log = { info: function () {}, warning: function () {}, error: function () {} };

var RULE = path.join(__dirname, "..", "rules", "office-tariff-window.js");
var m = require(RULE);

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

check("пик без ручной правки — защитные 5 °C", function () {
  assert.strictEqual(m.setpointFor("пик", 10, false), 5);
});
check("пик после ручной правки — базовая уставка", function () {
  assert.strictEqual(m.setpointFor("пик", 10, true), 10);
});
check("полупик — базовая уставка", function () {
  assert.strictEqual(m.setpointFor("полупик", 10, false), 10);
});
check("ночь — базовая уставка, даже если она не 10", function () {
  assert.strictEqual(m.setpointFor("ночь", 12, false), 12);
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

check("пустая ячейка — 10 °C", function () {
  assert.strictEqual(m.baseOrDefault(""), 10);
});
check("ноль — 10 °C (0 уставкой офиса быть не может)", function () {
  assert.strictEqual(m.baseOrDefault("0"), 10);
});
check("мусор — 10 °C", function () {
  assert.strictEqual(m.baseOrDefault("нет"), 10);
});
check("записанное значение читается", function () {
  assert.strictEqual(m.baseOrDefault("12.5"), 12.5);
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
  m.state.lastSetpoint = undefined;
  m.state.lastReason = "";
  m.state.noScenario = false;
}

// Обычный цикл: день — база, пик — 5, после пика — снова база.
reset();
setClock("12:00");
dev["wbsc_office2/target_temperature"] = 10;
m.tick();
check("днём правило запоминает базу и уставку не трогает", function () {
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "10");
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 10);
});

setClock("09:00");
m.tick();
check("в пике ставит 5 °C", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 5);
  assert.strictEqual(dev["office-tariff-window/setpoint_now"], "5");
});
check("база в пике не перезаписывается", function () {
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "10");
});

dev["wbsc_office2/target_temperature"] = 12;
m.tick();
check("ручную правку в пике не затирает", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 12);
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "12");
  assert.strictEqual(dev["office-tariff-window/peak_yield"], "2026-11-29#08:00");
});

dev["wbsc_office2/target_temperature"] = 18;
m.tick();
check("повторную правку в том же окне тоже не затирает", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 18);
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "18");
});

setClock("12:00");
m.tick();
check("после окна держится новая база", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 18);
  assert.strictEqual(dev["office-tariff-window/peak_yield"], "");
});

// Первый запуск правила пришёлся на пик, база ещё не записана.
reset();
setClock("21:00");
dev["wbsc_office2/target_temperature"] = 15;
m.tick();
check("первый запуск в пике не затирает уставку владельца", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 15);
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "15");
});

// База потеряна (ячейка пуста), а на канале уже защитные 5 °C — это наш след.
reset();
setClock("21:00");
dev["wbsc_office2/target_temperature"] = 5;
m.tick();
check("5 °C при пустой базе в пике не становятся базой", function () {
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], "10");
  assert.strictEqual(dev["office-tariff-window/peak_yield"], undefined);
});
setClock("12:00");
m.tick();
check("после пика возвращается fallback, а не 5 °C", function () {
  assert.strictEqual(dev["wbsc_office2/target_temperature"], 10);
});

// Пустая или нулевая уставка сценария — не значение.
reset();
setClock("12:00");
dev["wbsc_office2/target_temperature"] = "";
m.tick();
check("пустая уставка не пишется как база", function () {
  assert.strictEqual(dev["office-tariff-window/base_setpoint"], undefined);
  assert.strictEqual(dev["wbsc_office2/target_temperature"], "");
});

Date.now = realNow;

if (failures > 0) {
  console.log("\n" + failures + " проверок провалено");
  process.exit(1);
}
console.log("\nвсе проверки пройдены");
