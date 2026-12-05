// Version: 3
// Термостаты офиса и курятника: в часы пика тарифа защитная уставка.
//
// Задача: в зоне пика трёхзонного тарифа (08:00-11:00, 20:00-22:00) не греть
// помещение по самой дорогой цене. В полупик и ночь сценарии работают как
// раньше (уставка владельца).
//
// v3 (05.12.2026): правило стало двухканальным — офис (поведение v2 не
// меняется) и курятник. Курятник управляется тем же кодом: свой VD
// henhouse-tariff-window со своими ячейками base_setpoint / peak_yield,
// но тарифные зоны общие. Для курятника защитная уставка 8 °C, а не 5 °C.
//
// Почему для курятника уставка, а не выключение сценария: до v3 днём с
// восхода до заката его сценарий выключало правило kuryatnik-termo-dayoff.js
// (открывали лаз для выгула, а вместе с ним — продых). 04-05.12.2026 это дало
// за сутки падение с 13 до 1.9 °C. Минимум канала сценария — 5 °C, поэтому
// днём нужен свой пол: птица должна иметь сухое место не ниже 8 °C даже при
// открытом лазе. Правило удалено вместе с v3: единственный писатель
// rule_enabled/реле — сценарий wb-scenarios.
//
// Почему уставка, а не выключение сценария (офис, v1 выключал rule_enabled):
// в офисе хранится химия для бассейна, и «совсем без отопления» — это риск.
// С понижением уставки правила в пик остаётся работающий регулятор: если
// это правило упадёт, зависнет или его снимут, сценарий продолжит держать
// защитную уставку, а не оставит помещение без нагрева вообще (инцидент
// 19.11.2026: сценарий офиса остался выключенным на трое суток при 7 °C).
//
// 5 °C — минимум канала wbsc_office2/target_temperature (temperatureLimits
// min в /etc/wb-scenarios.conf). Ниже сценарий не примет, поэтому уставку
// не опускаем: при гистерезисе 0.5 конвектор включится на 4.5 °C. Меньше
// не нужно — задача правила не «выстудить офис», а не греть в дорогой час.
// У канала курятника тот же минимальный предел, но его защитные 8 °C выше:
// 5 °C для птицы — не защита.
//
// heating_allowed всегда 1: правило нагрев не запрещает, оно только понижает
// уставку. Канал сохранён для scenario-keepalive.js (он подавляется по этому
// каналу), поэтому сторож снова лечит аварийно выключенный сценарий и в пик —
// безопасно, потому что уставка в пик защитная.
//
// Уставка владельца не захардкожена: правило запоминает её в ячейке
// base_setpoint (значения ячеек переживают рестарт wb-rules). Если человек
// меняет уставку в пике руками — это трактуется как ручное вмешательство:
// правило принимает новое значение за базовое и до конца текущего окна пика
// его не трогает (ячейка peak_yield хранит окно, в котором так случилось).
//
// Если канал одного помещения пропал (сценарий переименовали, шлейф
// отвалился), правило пишет это только в его VD и продолжает работать с
// остальными: общий ранний выход валил бы второе помещение заодно с первым.
//
// Время считаем сами: Date.now() в UTC + TZ_OFFSET_MIN (Самара, UTC+4).
// Часовой пояс контроллера может быть Europe/Moscow — на него не опираемся.
//
// Движок wb-rules — ECMAScript 5.1, поэтому var и function.

var CFG = {
    tzOffsetMin: 240,                    // Самара, UTC+4
    tickMs: 30 * 1000,
    // Помещения. key — имя для логов, vd — VD сценария термостата
    // (wb-scenarios), dev — свой VD правила (значения его ячеек переживают
    // рестарт wb-rules).
    zones: [
        {
            key: 'office',
            logLabel: 'офис',
            title: 'Офис: тарифные зоны',
            vd: 'wbsc_office2',
            dev: 'office-tariff-window',
            peakSetpoint: 5,             // защитная уставка в пике (минимум канала)
            fallback: 10                 // если base_setpoint ещё не записан
        },
        {
            key: 'henhouse',
            logLabel: 'курятник',
            title: 'Курятник: тарифные зоны',
            vd: 'wbsc_henhouse2',
            dev: 'henhouse-tariff-window',
            peakSetpoint: 8,             // птица: ниже 8 °C не опускаем и в пике
            fallback: 13
        }
    ]
};

// Тарифные зоны (трёхзонный тариф): интервалы в минутах от полуночи.
// пик      08:00-11:00, 20:00-22:00
// полупик  07:00-08:00, 11:00-20:00, 22:00-23:00
// ночь     23:00-07:00
var PEAK = [
    [8 * 60, 11 * 60],
    [20 * 60, 22 * 60]
];
var SEMI = [
    [7 * 60, 8 * 60],
    [11 * 60, 20 * 60],
    [22 * 60, 23 * 60]
];

var ZONE_PEAK = 'пик';
var ZONE_SEMI = 'полупик';
var ZONE_NIGHT = 'ночь';

// Границы окон для nextSwitch — тоже из PEAK, чтобы расписание жило в одном месте.
var EDGES = [];
for (var EDGE_I = 0; EDGE_I < PEAK.length; EDGE_I++) {
    EDGES.push(PEAK[EDGE_I][0]);
    EDGES.push(PEAK[EDGE_I][1]);
}
EDGES.sort(function (a, b) { return a - b; });

function inRanges(minutes, ranges) {
    for (var i = 0; i < ranges.length; i++) {
        if (minutes >= ranges[i][0] && minutes < ranges[i][1]) {
            return true;
        }
    }
    return false;
}

// Зона тарифа для минуты суток (0..1439).
function zoneAt(minutes) {
    if (inRanges(minutes, PEAK)) {
        return ZONE_PEAK;
    }
    if (inRanges(minutes, SEMI)) {
        return ZONE_SEMI;
    }
    return ZONE_NIGHT;
}

function pad2(value) {
    return (value < 10 ? '0' : '') + value;
}

function toTimeStr(totalMinutes) {
    var m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440;
    return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
}

// Ключ текущего окна пика: дата плюс начало окна. Нужен, чтобы ручная правка
// в пике действовала до конца именно этого окна, а не «навсегда» и не
// сбрасывалась рестартом правила. Вне пика — пустая строка.
// Расписание берётся из PEAK: вторая копия интервалов разошлась бы с ним
// молча при смене тарифных окон.
function peakWindowKey(minutes, dayKey) {
    for (var i = 0; i < PEAK.length; i++) {
        if (minutes >= PEAK[i][0] && minutes < PEAK[i][1]) {
            return dayKey + '#' + toTimeStr(PEAK[i][0]);
        }
    }
    return '';
}

// Базовая уставка из ячейки VD. Пустая строка, мусор и ноль — «ещё не
// записана»: 0 законной уставкой быть не может. Резерв — своё у каждого
// помещения (офис 10, курятник 13).
function baseOrDefault(value, fallback) {
    var n = Number(value);
    if (isFinite(n) && n > 0) {
        return n;
    }
    return fallback;
}

// Уставка, которую правило должно держать в этой зоне.
function setpointFor(zone, base, yielded, peakSetpoint) {
    if (zone === ZONE_PEAK && !yielded) {
        return peakSetpoint;
    }
    return base;
}

// Ближайшая граница смены уставки.
// Возвращает {minutes, back, backNow, tomorrow}. Границы после полуночи
// отдаются как «завтра» (minutes > 1440), иначе вечером витрина пустеет
// на два часа и выглядит как сбой расчёта.
function nextSwitch(minutes) {
    var backNow = zoneAt(minutes) !== ZONE_PEAK;
    for (var i = 0; i < EDGES.length; i++) {
        if (EDGES[i] > minutes) {
            return {
                minutes: EDGES[i],
                back: zoneAt(EDGES[i]) !== ZONE_PEAK,
                backNow: backNow,
                tomorrow: false
            };
        }
    }
    return {
        minutes: EDGES[0] + 1440,
        back: zoneAt(EDGES[0]) !== ZONE_PEAK,
        backNow: backNow,
        tomorrow: true
    };
}

function localMinutesOfDay(localMs) {
    var d = new Date(localMs);
    return d.getUTCHours() * 60 + d.getUTCMinutes() + d.getUTCSeconds() / 60;
}

function dayKeyOf(localMs) {
    var d = new Date(localMs);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

// Виртуальные устройства и состояние — по одной штуке на помещение из CFG.zones.
var states = {};

function makeVd(z) {
    defineVirtualDevice(z.dev, {
        title: z.title,
        cells: {
            enabled: {
                title: 'Автоматика включена',
                type: 'switch',
                value: true
            },
            manual: {
                title: 'Ручной режим до конца суток',
                type: 'switch',
                value: false
            },
            manual_day: {
                title: 'Ручной режим включён (дата)',
                type: 'text',
                value: '',
                readonly: true
            },
            heating_allowed: {
                title: 'Нагрев разрешён',
                type: 'switch',
                value: true,
                readonly: true
            },
            base_setpoint: {
                title: 'Уставка владельца, °C',
                type: 'text',
                value: '',
                readonly: true
            },
            setpoint_now: {
                title: 'Уставка сейчас, °C',
                type: 'text',
                value: '',
                readonly: true
            },
            peak_yield: {
                title: 'Ручная правка в пике (окно)',
                type: 'text',
                value: '',
                readonly: true
            },
            zone: {
                title: 'Зона тарифа',
                type: 'text',
                value: '',
                readonly: true
            },
            reason: {
                title: 'Причина',
                type: 'text',
                value: '',
                readonly: true
            },
            next_event: {
                title: 'Следующее переключение',
                type: 'text',
                value: '',
                readonly: true
            }
        }
    });
    states[z.key] = {
        lastSetpoint: undefined,   // уставка, которую видели на прошлом тике
        lastWritten: undefined,    // что правило само записало последним тиком
        lastReason: '',
        noScenario: false,         // внешний канал target_temperature не виден
        warnKey: ''                // чтобы не сыпать warning каждый тик
    };
}

for (var ZI = 0; ZI < CFG.zones.length; ZI++) {
    makeVd(CFG.zones[ZI]);
}

// Запись в VD только при изменении: иначе каждое тиканье публикует пакет
// в топик, и MQTT-триггер в HA срабатывает на каждое сообщение.
function setCell(z, control, value) {
    var topic = z.dev + '/' + control;
    if (dev[topic] !== value) {
        dev[topic] = value;
    }
}

// Запись уставки в сценарий с проверкой: чужой контрол может отвергнуть
// значение (например, если владелец сузит temperatureLimits), и тогда
// витрина не должна показывать, что правило своё сделало.
function writeSetpoint(z, value) {
    var st = states[z.key];
    dev[z.vd + '/target_temperature'] = value;
    var now = Number(dev[z.vd + '/target_temperature']);
    if (now !== value) {
        var key = z.vd + ':' + value;
        if (st.warnKey !== key) {
            st.warnKey = key;
            log.warning(z.logLabel + ' по тарифу: сценарий не принял уставку ' + value +
                ' (на шине ' + now + ')');
        }
        return false;
    }
    st.warnKey = '';
    st.lastWritten = value;
    return true;
}

// Человеческая причина решения — из тех же входов, что и уставка.
function reasonFor(z, zone, automatic, yielded, disabled) {
    if (!automatic) {
        return disabled ? 'автоматика выключена' : 'ручной режим до конца суток';
    }
    if (zone === ZONE_PEAK) {
        return yielded ? 'ручная правка в пике, уставку не меняю'
                       : 'пик тарифа: уставка ' + z.peakSetpoint + ' °C';
    }
    return zone === ZONE_NIGHT ? 'ночь: уставка по термостату'
                               : 'полупик: уставка по термостату';
}

function tickZone(z, record) {
    var st = states[z.key];
    var localMs = Date.now() + CFG.tzOffsetMin * 60000;
    var minutes = localMinutesOfDay(localMs);
    var key = dayKeyOf(localMs);

    // Внешний канал может исчезнуть (сценарий переименовали, шлейф отвалился).
    // Без проверки правило молча ретраило бы запись каждые 30 с, а витрина
    // показывала бы штатное состояние при неработающем управлении. Сбой
    // одного помещения не должен валить остальные: выходим из этого тик.
    var raw = dev[z.vd + '/target_temperature'];
    if (raw === undefined) {
        setCell(z, 'reason', 'нет сценария ' + z.vd);
        setCell(z, 'next_event', '');
        if (!st.noScenario) {
            st.noScenario = true;
            log.error(z.logLabel + ' по тарифу: не найден ' + z.vd + '/target_temperature — ' +
                'понижение уставки не работает');
        }
        return;
    }
    if (st.noScenario) {
        st.noScenario = false;
        st.lastReason = '';
        // Уставка из прошлой жизни канала — это не ручная правка: сбрасываем
        // память, иначе первое чтение после восстановления перезапишет базу.
        st.lastSetpoint = undefined;
        log.info(z.logLabel + ' по тарифу: сценарий снова виден, управление восстановлено');
    }

    // Сценарий мог выключиться снаружи (выключили руками, сторож встал
    // в тормоз, чужое правило). Писать уставку в выключенный сценарий
    // бессмысленно, а витрина не должна показывать штатную работу.
    var ruleEnabled = dev[z.vd + '/rule_enabled'];
    if (ruleEnabled === 0 || ruleEnabled === false) {
        setCell(z, 'reason', 'сценарий ' + z.vd + ' выключен (rule_enabled = 0)');
        setCell(z, 'next_event', '');
        // Пока сценарий выключен, уставку на нём могут поменять (человек,
        // возврат сохранённого значения). Память о ней не должна пережить этот
        // промежуток, иначе первое чтение после включения выдаст себя за
        // ручную правку.
        st.lastSetpoint = undefined;
        st.lastWritten = undefined;
        return;
    }

    // Числом, а не строкой: range-контрол может отдать '5', а сравнение
    // '5' === 5 ложно, и правило писало бы в чужой топик каждые 30 секунд.
    var setpoint = Number(raw);
    if (!isFinite(setpoint) || setpoint <= 0) {
        setCell(z, 'reason', 'уставка сценария недостоверна: ' + raw);
        setCell(z, 'next_event', '');
        return;
    }

    // Ручной режим живёт до конца суток. Дата включения берётся из ячейки VD:
    // значения ячеек переживают рестарт wb-rules, а state в памяти — нет,
    // иначе первый тик после деплоя сбрасывал бы выбор пользователя.
    var manualDay = dev[z.dev + '/manual_day'];
    if (dev[z.dev + '/manual'] === true) {
        if (!manualDay) {
            setCell(z, 'manual_day', key);           // только что включили руками
        } else if (manualDay !== key) {
            setCell(z, 'manual', false);             // сутки сменились
            setCell(z, 'manual_day', '');
            log.info(z.logLabel + ' по тарифу: ручной режим сброшен, новые сутки ' + key);
        }
    } else if (manualDay) {
        setCell(z, 'manual_day', '');                // выключили руками
    }

    var zone = zoneAt(minutes);
    var peakKey = peakWindowKey(minutes, key);
    var cellBase = Number(dev[z.dev + '/base_setpoint']);
    var baseKnown = isFinite(cellBase) && cellBase > 0;
    var base = baseOrDefault(cellBase, z.fallback);
    var yielded = peakKey !== '' && dev[z.dev + '/peak_yield'] === peakKey;
    // Что считается ручной правкой: правило само пишет уставку только при
    // входе в пик (понижение до защитной) и при выходе (возврат базы).
    // Изменение внутри пика без участия правила — это человек.
    var isPeakValue = setpoint === z.peakSetpoint;

    if (zone !== ZONE_PEAK) {
        // Вне пика база — то, что стоит на сценарии. Остаток окна пика
        // (правило само поставило защитную уставку в пике и ещё не вернуло
        // базу) базой не становится. Отличаем по трём признакам сразу: на
        // канале ровно защитная уставка, в ячейке другая база, и последняя
        // запись правила была защитной уставкой (вход в этот пик).
        // В памяти не было записи (рестарт правила) — считаем хвостом при
        // любой базе, кроме совпадающей: защитное значение базой владельца
        // не бывает, если только человек не выставит ровно его (тогда
        // канал и ячейка совпадают).
        // Хвост узнаём по памяти записи. Память теряется только при рестарте
        // правила — тогда остаток окна пика на канале неотличим от уставки,
        // которую владелец выставил руками, и действует безопасная сторона:
        // база в ячейке сохранится (она не перезаписывается), а следующий
        // вход в пик понизит уставку заново.
        var tailByMemory = st.lastWritten === z.peakSetpoint || (st.lastWritten === undefined && baseKnown);
        var isTail = isPeakValue && tailByMemory &&
            (!baseKnown || cellBase !== setpoint);
        if (!isTail) {
            base = setpoint;
            baseKnown = true;
            setCell(z, 'base_setpoint', String(base));
            setCell(z, 'peak_yield', '');        // вне пика правка исчерпана
        }
    } else if (!baseKnown && isPeakValue) {
        // Базы нет, а на канале защитная уставка — след после потери ячейки
        // (значение канала рестарт переживает, ячейка — нет). За базу её
        // принимать нельзя, иначе помещение останется на защитном значении
        // навсегда. Как и вне пика — fallback.
        base = z.fallback;
        baseKnown = true;
        setCell(z, 'base_setpoint', String(base));
        setCell(z, 'peak_yield', peakKey);        // наш след, а не правка человека
        // yielded не ставим и peak_yield не трогаем: на канале уже защитная
        // уставка, want совпадёт с ней, и правило переписывать ничего не будет.
        log.info(z.logLabel + ' по тарифу: базы нет, на канале след ' + setpoint +
            ' °C — принимаю базой ' + base + ' °C');
    } else if (!baseKnown) {
        // Первый запуск пришёлся на пик, базы ещё нет. Понижать не с чем
        // сравнивать: принимаю текущую уставку за базовую и это окно не
        // трогаю, иначе после пика владельцу вернулось бы не его значение.
        base = setpoint;
        baseKnown = true;
        setCell(z, 'base_setpoint', String(base));
        setCell(z, 'peak_yield', peakKey);
        yielded = true;
        log.info(z.logLabel + ' по тарифу: базы нет, в пике принята текущая уставка ' +
            setpoint + ' °C как базовая');
    } else if (!isPeakValue &&
            ((st.lastSetpoint !== undefined && st.lastSetpoint !== setpoint) ||
             st.lastWritten === setpoint)) {
        // Уставку изменили внутри пика. Защитную сюда не пускаем: она либо
        // наша же запись, либо пол, который владелец держит постоянно (тогда
        // он уже лежит в базе и ничего делать не нужно).
        // Изменилось внутри пика: человек поднял или опустил уставку.
        // Значение становится базой и до конца окна не откатывается.
        base = setpoint;
        setCell(z, 'base_setpoint', String(base));
        if (!yielded) {
            setCell(z, 'peak_yield', peakKey);
            yielded = true;
        }
        log.info(z.logLabel + ' по тарифу: уставка изменена руками в пике (' + setpoint +
            ' °C), до конца окна не понижаю');
    }

    var automatic = dev[z.dev + '/enabled'] !== false && dev[z.dev + '/manual'] !== true;
    var want = automatic ? setpointFor(zone, base, yielded, z.peakSetpoint) : base;
    var reason = reasonFor(z, zone, automatic, yielded, dev[z.dev + '/enabled'] === false);

    setCell(z, 'zone', zone);
    setCell(z, 'heating_allowed', true);
    setCell(z, 'reason', reason);
    if (peakKey === '') {
        setCell(z, 'peak_yield', '');                // окно сменилось — правка исчерпана
    }

    var next = nextSwitch(minutes);
    setCell(z, 'next_event', (next.tomorrow ? 'завтра ' : '') +
        (next.back ? 'вернуть уставку ' + base + ' ' : 'понизить уставку до ' +
            z.peakSetpoint + ' ') + toTimeStr(next.minutes));

    // В окне загрузки (record === false) уставку не запоминаем: иначе значение,
    // прочитанное до того, как сценарий устоится, выдаст себя за ручную правку.
    if (record !== false) {
        st.lastSetpoint = setpoint;
        if (st.lastWritten === setpoint) {
            st.lastWritten = undefined;      // наша запись подтверждена каналом
        }
    }

    if (setpoint === want) {
        setCell(z, 'setpoint_now', String(want));
        if (st.lastWritten === setpoint) { st.lastWritten = undefined; }
        return;
    }
    if (!writeSetpoint(z, want)) {
        // Витрина не должна показывать уставку, которую сценарий не принял.
        return;
    }
    setCell(z, 'setpoint_now', String(want));
    if (reason !== st.lastReason) {
        st.lastReason = reason;
        log.info(z.logLabel + ' по тарифу: уставка ' + want + ' °C (' + reason + ')');
    }
}

// record === false — окно загрузки: увиденные уставки не запоминаем.
// Отказ одной зоны не должен останавливать вторую: исключение ловим на зону.
function tick(record) {
    for (var i = 0; i < CFG.zones.length; i++) {
        try {
            tickZone(CFG.zones[i], record);
        } catch (e) {
            log.error(CFG.zones[i].logLabel + ' по тарифу: ошибка тика — ' + e);
        }
    }
}

setInterval(tick, CFG.tickMs);

// Как только автоматику включают переключателем или снимают ручной режим —
// приводим уставки в норму сразу, не дожидаясь ближайшего тика (до 30 с).
// Список наблюдаемых топиков зависит от CFG.zones, поэтому собирается здесь же.
var watchTopics = [];
for (var WI = 0; WI < CFG.zones.length; WI++) {
    watchTopics.push(CFG.zones[WI].dev + '/enabled');
    watchTopics.push(CFG.zones[WI].dev + '/manual');
}

defineRule('office-tariff-window-immediate', {
    whenChanged: watchTopics,
    then: function () {
        tick(false);                 // в окне загрузки уставку не запоминаем
    }
});

// Первый расчёт — отложенно, а не сразу на загрузке файла. При старте
// в пике ранний tick() успевает прочитать уставку, которой правило не видело
// в прошлом окне, и потом принимает её за ручную правку. Через CFG.tickMs
// состояние уже соответствует «как было до окна». Пока ждём — дёргаем tick
// только по событиям переключателей, но не помним, что видели уставку
// (tick(false) не обновляет st.lastSetpoint = первое чтение не считается
// правкой). Таймер в wb-rules — setTimeout (как в остальных домашних
// правилах); в тестах он заглушка, тест вызывает tick() сам.
setTimeout(function () { tick(true); }, CFG.tickMs);

// Для тестов в node (tests/office-tariff-window.test.js): на контроллере
// module отсутствует, экспорт не мешает.
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        zoneAt: zoneAt,
        nextSwitch: nextSwitch,
        inRanges: inRanges,
        peakWindowKey: peakWindowKey,
        baseOrDefault: baseOrDefault,
        setpointFor: setpointFor,
        tick: tick,
        states: states,
        CFG: CFG,
        PEAK: PEAK,
        SEMI: SEMI
    };
}
