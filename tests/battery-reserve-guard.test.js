// Тест сторожа резерва.
//   node tests/battery-reserve-guard.test.js
//
// Сценарии переходов проверяются на заглушках wb-rules: dev, defineVirtualDevice,
// defineRule, cron. Эталон — поведение, а не «истина физики»: меняешь пороги
// или логику — меняешь тест осознанно.

var assert = require('assert');

var dev = {};
var cells = {};
var rules = {};

global.dev = dev;
global.defineVirtualDevice = function (name, cfg) {
    cells[name] = cfg.cells;
    Object.keys(cfg.cells).forEach(function (key) {
        dev[name + '/' + key] = cfg.cells[key].value;
    });
};
global.defineRule = function (name, cfg) {
    rules[name] = cfg;
};
global.cron = function (expr) {
    return expr;
};
global.log = function () {};
// publish в wb-rules пишет в /devices/<dev>/controls/<cell>/on — эмулируем тем же
// эффектом, чтобы тест видел результат так же, как MQTT
global.publish = function (topic, payload) {
    var m = /^\/devices\/(.+)\/controls\/(.+)\/on$/.exec(topic);
    if (!m) return;
    var value = payload;
    if (value === 'true') value = true;
    else if (value === 'false') value = false;
    else if (/^-?\d+(\.\d+)?$/.test(value)) value = Number(value);
    dev[m[1] + '/' + m[2]] = value;
};

var guard = require('../rules/battery-reserve-guard.js');

var passed = 0;
function ok(cond, msg) {
    assert.ok(cond, msg);
    passed++;
}

function set(path, value) {
    dev[path] = value;
}

function power(pump) {
    return dev['pump-pwm-controller-' + pump + '/power'];
}

function hold(loop) {
    return dev['pump-delta-pid-' + loop + '/hold'];
}

function reset() {
    set('victron-venus/ac-input-source', 1);
    set('victron-venus/battery-soc', 100);
    set('victron-venus/battery-state', 0);
    set('battery-reserve-guard/enabled', true);
    set('battery-reserve-guard/soc_threshold', 50);
    set('battery-reserve-guard/min_power', 100);
    set('pump-pwm-controller-underfloor-heating-2/power', 500);
    set('pump-pwm-controller-underfloor-heating-1/power', 600);
    set('pump-pwm-controller-primary-ring/power', 0);
    set('pump-delta-pid-underfloor-2/hold', false);
    set('pump-delta-pid-underfloor-1/hold', false);
    // вернуть сторожа в норму: иначе он остаётся в экономии с прошлого сценария
    // и уставка кольца не перезапоминается
    guard.update();
}

// 1. Сеть, полный SOC — ничего не трогаем
reset();
guard.update();
ok(dev['battery-reserve-guard/mode'] === 0, 'сеть: режим «норма»');
ok(power('underfloor-heating-2') === 500, 'сеть: скорость 2Э не изменилась');
ok(hold('underfloor-2') === false, 'сеть: ПИД не на паузе');

// 2. Переход на батарею при SOC ниже порога — минимум и пауза ПИД
reset();
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
set('victron-venus/battery-state', 2);
guard.update();
ok(dev['battery-reserve-guard/mode'] === 1, 'батарея 40 %: режим «экономия»');
ok(power('underfloor-heating-2') === 100, 'батарея 40 %: 2Э на минимуме');
ok(power('underfloor-heating-1') === 100, 'батарея 40 %: 1Э на минимуме');
ok(power('primary-ring') === 0, 'батарея 40 %: кольцо на своём минимуме 0, а не на 100');
ok(hold('underfloor-2') === true && hold('underfloor-1') === true,
    'батарея 40 %: ПИД на паузе, иначе перезапишет минимум');

// 2a. Кольцо с ненулевой уставкой: на резерв уходит в 0, на сети — обратно
reset();
set('pump-pwm-controller-primary-ring/power', 400);
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
guard.update();
ok(power('primary-ring') === 0, 'кольцо с 400 ушло в 0, а не в 100');
set('victron-venus/ac-input-source', 1);
guard.update();
ok(power('primary-ring') === 400, 'на сети кольцу вернулась прежняя уставка 400');

// 3. Возврат сети — немедленно в норму, независимо от SOC
set('victron-venus/ac-input-source', 1);
set('victron-venus/battery-soc', 41);
guard.update();
ok(dev['battery-reserve-guard/mode'] === 0, 'сеть вернулась: режим «норма»');
ok(hold('underfloor-2') === false, 'сеть вернулась: ПИД отпущен');
ok(power('primary-ring') === 400, 'сеть вернулась: кольцо осталось на своей уставке 400');

// 4. На батарее, но SOC выше порога — не ограничиваем, и режим это честно показывает
reset();
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 75);
guard.update();
ok(power('underfloor-heating-2') === 500, 'батарея 75 %: скорость не менялась');
ok(dev['battery-reserve-guard/mode'] === 3, 'батарея 75 %: режим «на резерве», а не «экономия»');

// 5. Гистерезис: на пороге обратно не выходим, только на порог + 5
reset();
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
guard.update();
ok(power('underfloor-heating-2') === 100, 'вошли в экономию');
set('victron-venus/battery-soc', 52);
guard.update();
ok(hold('underfloor-2') === true, 'SOC 52 % при пороге 50: ограничение держится');
set('victron-venus/battery-soc', 55);
guard.update();
ok(hold('underfloor-2') === false, 'SOC 55 % (порог + 5): ПИД снова управляет');

// 6. Нет данных Victron — fail-open, отопление важнее экономии
reset();
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
guard.update();
ok(power('underfloor-heating-2') === 100, 'экономия включена');
set('victron-venus/battery-soc', 'unavailable');
guard.update();
ok(dev['battery-reserve-guard/mode'] === 2, 'нет SOC: режим «нет данных»');
ok(hold('underfloor-2') === false, 'нет SOC: ограничение снято');

// 6a. Отказ связи приходит как error_value 0xFFFF, а не как пропажа канала
reset();
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
guard.update();
ok(power('underfloor-heating-2') === 100, 'экономия включена на живых данных');
set('victron-venus/battery-soc', 65535);
guard.update();
ok(dev['battery-reserve-guard/mode'] === 2, 'SOC 0xFFFF: режим «нет данных»');
ok(power('underfloor-heating-2') !== 0, 'SOC 0xFFFF: насосы не загнаны в стоп');
set('victron-venus/battery-soc', 40);
set('victron-venus/ac-input-source', 65535);
guard.update();
ok(dev['battery-reserve-guard/mode'] === 2, 'источник 0xFFFF: режим «нет данных»');

// 6b. Уставка кольца приходит позже (правила грузятся по алфавиту)
reset();
delete dev['pump-pwm-controller-primary-ring/power'];
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 40);
guard.update();
ok(dev['battery-reserve-guard/mode'] === 1, 'канала кольца нет: экономия всё равно включается');
ok(hold('underfloor-2') === true, 'канала кольца нет: ПИД на паузе');
set('pump-pwm-controller-primary-ring/power', 40);
guard.update();
ok(power('primary-ring') === 0, 'кольцо ушло на свой минимум 0, как только канал появился');
set('victron-venus/ac-input-source', 1);
guard.update();
ok(power('primary-ring') === 40, 'уставка кольца вернулась прежней (40)');


// 7. Сторож выключен — не вмешивается
reset();
set('battery-reserve-guard/enabled', false);
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 20);
guard.update();
ok(power('underfloor-heating-2') === 500, 'выключен: скорость не тронута');

// 8. Порог правится с панели
reset();
set('battery-reserve-guard/soc_threshold', 70);
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 65);
guard.update();
ok(power('underfloor-heating-2') === 100, 'порог 70 %: при 65 % включается экономия');

// 9. Минимальная скорость правится с панели
reset();
set('battery-reserve-guard/min_power', 150);
set('victron-venus/ac-input-source', 240);
set('victron-venus/battery-soc', 30);
guard.update();
ok(power('underfloor-heating-2') === 150, 'min_power с панели применяется');

// 10. Минимум не ниже границы срыва протока: d = 8400 - 7.4 * power
function duty(p) { return 8400 - 7.4 * p; }
ok(duty(100) === 7660, 'power 100 даёт скважность 7660');
ok(duty(100) < 8178, 'запас до измеренной границы срыва (d 8178) есть');

// 11. Правила объявлены и периодика — cron-функцией, а не объектом
ok(typeof rules['battery-reserve-guard-soc'].then === 'function', 'правило по изменению объявлено');
ok(typeof rules['battery-reserve-guard-tick'].when === 'string', 'cron передан строкой через cron()');

console.log('ok ' + passed + ' проверок');
