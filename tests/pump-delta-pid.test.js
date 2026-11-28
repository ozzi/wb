// Тест регулятора насоса ТП по ΔT (v5).
//   node tests/pump-delta-pid.test.js
//
// Движок pid-engine.mod подменяется заглушкой: тест проверяет обвязку —
// нижний предел скорости, безопасное состояние без датчиков, физические
// границы ΔT и паузы, а не математику ПИД (она живёт в пакете wb-scenarios).
//
// Каждый сценарий поднимает правило заново: внутренний lastPower правило
// запоминает при загрузке из канала насоса, поэтому состояние между сценариями
// не переносится.

var assert = require('assert');
var Module = require('module');
var path = require('path');
var fs = require('fs');

var passed = 0;
function ok(cond, msg) {
    assert.ok(cond, msg);
    passed++;
}

// --- заглушка pid-engine.mod -------------------------------------------------
// compute() возвращает степень дросселирования 0..100; 100 = минимальные обороты
var pidOutput = 100;
var PidEngine = function () {
    this.lastMeasurement = null;
    this.reset = function () {};
    this.compute = function () { return pidOutput; };
};
var originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'pid-engine.mod') return { PidEngine: PidEngine };
    return originalLoad.apply(this, arguments);
};

// --- заглушки wb-rules -------------------------------------------------------
var dev = {};
var timers = [];
global.dev = dev;
global.defineVirtualDevice = function (name, cfg) {
    Object.keys(cfg.cells).forEach(function (k) {
        dev[name + '/' + k] = cfg.cells[k].value;
    });
};
global.defineRule = function () {};
global.setInterval = function (fn) { timers.push(fn); return timers.length; };
global.publish = function (topic, payload) {
    var m = /^\/devices\/(.+)\/controls\/(.+)\/on$/.exec(topic);
    if (!m) return;
    var value = payload;
    if (/^-?\d+(\.\d+)?$/.test(value)) value = Number(value);
    dev[m[1] + '/' + m[2]] = value;
};
global.log = function () {};

var RULE = path.join(__dirname, '../rules/pump-delta-pid.js');
var LOOP = 'delta-temp-underfloor-2';
var PID = 'pump-delta-pid-underfloor-2';
var PUMP = 'pump-pwm-controller-underfloor-heating-2';

// Поднять правило с нужным стартовым power насоса (его правило читает при загрузке)
function boot(startPower, inlet) {
    dev = {};
    timers = [];
    global.dev = dev;
    dev[PUMP + '/power'] = startPower;
    dev['wb-ms_25/External Sensor 1'] = inlet === undefined ? 30 : inlet;
    delete require.cache[require.resolve(RULE)];
    require(RULE);
    dev[PID + '/enabled'] = true;
    dev[PID + '/setpoint'] = 5;
    dev[PID + '/bias'] = 50;
    dev[LOOP + '/delta'] = 5;
    dev[LOOP + '/valid'] = true;
    pidOutput = 100;
}

// Второй makeDeltaPid в файле — контур 2Э
function cycle() { timers[1](); }
function power() { return dev[PUMP + '/power']; }
function status() { return dev[PID + '/status']; }

// 1. ПИД просит минимум — насос держится на границе срыва протока, а не на нуле
boot(500);
cycle();
ok(power() === 400, 'ПИД просит минимум: шаг вниз 500 → 400');
cycle(); cycle(); cycle();
ok(power() === 100, 'дошли до минимума и остановились на нём, а не на нуле');
cycle();
ok(power() === 100, 'ниже минимума не опускается');
ok(status() === 'работа', 'нормальный режим — «работа»');

// 2. Шаг ограничен 100 за цикл даже при полном запросе скорости
boot(500);
pidOutput = 0;
cycle();
ok(power() === 600, 'шаг ограничен: 500 → 600 за цикл');
cycle();
ok(power() === 700, 'следующий цикл: 600 → 700');

// 3. Нет достоверных данных — середина шкалы, а не стоп
boot(500);
dev[LOOP + '/valid'] = false;
cycle();
ok(power() === 500, 'датчики отвалились: FAILSAFE_POWER 500');
ok(/безопасной скорости/.test(status()), 'состояние говорит про безопасную скорость, а не «середину»');

// 4. Отрицательная ΔT — горелки нет: минимум, и НЕ пауза (дефект 21.11)
boot(600);
dev[LOOP + '/delta'] = -2.4;
cycle();
ok(power() === 600, 'ΔT −2,4: скорость не трогаем, только следим за нижним пределом');
ok(/ниже нуля/.test(status()), 'ΔT −2,4: состояние «держим минимум», а не пауза');
cycle();
ok(/ниже нуля/.test(status()), 'ΔT −2,4: и через цикл всё ещё минимум, не пауза');

boot(0);
dev[LOOP + '/delta'] = -2.4;
cycle();
ok(power() === 100, 'ΔT −2,4 с нулём: поднимаемся до минимума');

// 5. Низкая положительная ΔT не уводит в вечную паузу
boot(500);
dev[LOOP + '/delta'] = 1.2;
cycle();
ok(status() === 'работа', 'ΔT 1,2 при уставке 5: регулятор работает, паузы нет');

// 6. ΔT выше физической — мусор датчика, пауза
boot(500);
dev[LOOP + '/delta'] = 30;
cycle();
ok(/вне физического диапазона/.test(status()), 'ΔT 30: пауза по мусору датчика');
ok(power() >= 100, 'в этой паузе насос не ниже минимума');

// 7. Ручная пауза поднимает ноль до минимума
boot(0);
dev[PID + '/hold'] = true;
cycle();
ok(power() === 100, 'ручная пауза с нулём поднимает до минимума');
ok(/вручную/.test(status()), 'состояние: пауза вручную');

// 8. Выключенный регулятор не трогает насос
boot(500);
dev[PID + '/enabled'] = false;
cycle();
ok(power() === 500, 'выключен: power остаётся как был');

// 9. Скачок подачи ставит паузу и держит минимум
// Пауза ставится на четвёртом отсчёте: сравниваются подача сейчас и 3 цикла назад.
boot(500, 30);
cycle();
dev['wb-ms_25/External Sensor 1'] = 31.5;
cycle();
dev['wb-ms_25/External Sensor 1'] = 31.6;
cycle();
cycle();
ok(/переходный процесс/.test(status()), 'скачок подачи: пауза переходного процесса');
ok(power() >= 100, 'в паузе насос не ниже минимума');

// 10. Из паузы выходим через 90 с, а не через 240
var realNow = Date.now;
var shift = 0;
Date.now = function () { return realNow() + shift; };
boot(500, 30);
cycle();
dev['wb-ms_25/External Sensor 1'] = 31.5;
cycle();
dev['wb-ms_25/External Sensor 1'] = 31.6;
cycle();
cycle();
ok(/переходный процесс/.test(status()), 'пауза поставлена');
shift = 91 * 1000;
pidOutput = 0;
cycle();
ok(status() === 'работа', 'через 90 с пауза снята и регулятор считает снова');
Date.now = realNow;

// 11. Пороги правятся с панели, без перезаливки правила
boot(500);
dev[PID + '/min_power'] = 300;
pidOutput = 100;
cycle(); cycle(); cycle(); cycle();
ok(power() === 300, 'min_power 300 с панели: ниже не опускается');

boot(500);
dev[PID + '/failsafe_power'] = 350;
dev[LOOP + '/valid'] = false;
cycle();
ok(power() === 350, 'failsafe_power 350 с панели: без датчиков именно столько');

boot(500);
dev[PID + '/min_power'] = 200;
dev[PID + '/failsafe_power'] = 100;
dev[LOOP + '/valid'] = false;
cycle();
ok(power() === 200, 'failsafe ниже min_power: берётся минимум, а не зона срыва');

boot(500);
dev[PID + '/min_power'] = 0;
pidOutput = 100;
cycle(); cycle(); cycle(); cycle(); cycle();
ok(power() === 0, 'min_power 0: владелец осознанно снял ограничение');

// 12. Опорные значения в исходнике, а не в голове читателя
var src = fs.readFileSync(RULE, 'utf8');
ok(/var MIN_POWER = 100;/.test(src), 'MIN_POWER = 100 в исходнике');
ok(/var FAILSAFE_POWER = 500;/.test(src), 'FAILSAFE_POWER = 500 в исходнике');
ok(/MIN_SANE_DELTA = 0/.test(src) && /MAX_SANE_DELTA = 25/.test(src),
    'физические границы ΔT, а не «уставка ± 3 K»');
ok(!/TRANSIENT_SANE/.test(src), 'прежнего критерия «уставка ± 3 K» больше нет');
ok(/var TRANSIENT_PAUSE_SEC = 90;/.test(src), 'пауза по скачку 90 с');

console.log('ok ' + passed + ' проверок');
