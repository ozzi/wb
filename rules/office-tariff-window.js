// Version: 2
// Офис: в часы пика тарифа термостат держит защитную уставку.
//
// Задача: в зоне пика трёхзонного тарифа (08:00-11:00, 20:00-22:00) не греть
// офис по самой дорогой цене. В полупик и ночь сценарий работает как раньше
// (уставка владельца, по умолчанию 10 °C).
//
// Почему уставка, а не выключение сценария (v1 выключал rule_enabled):
// в офисе хранится химия для бассейна, и «совсем без отопления» — это риск.
// С понижением уставки правила в пик остаётся работающий регулятор: если
// это правило упадёт, зависнет или его снимут, сценарий продолжит держать
// защитные 5 °C, а не оставит помещение без нагрева вообще (инцидент 19.11.2026:
// сценарий офиса остался выключенным на трое суток при 7 °C в помещении).
//
// 5 °C — минимум канала wbsc_office2/target_temperature (temperatureLimits
// min в /etc/wb-scenarios.conf). Ниже сценарий не примет, поэтому уставку
// не опускаем: при гистерезисе 0.5 конвектор включится на 4.5 °C. Меньше
// не нужно — задача правила не «выстудить офис», а не греть в дорогой час.
//
// heating_allowed теперь всегда 1: правило нагрев не запрещает, оно только
// понижает уставку. Канал сохранён для scenario-keepalive.js (он подавляется
// по этому каналу), поэтому сторож снова лечит аварийно выключенный сценарий
// и в пик — безопасно, потому что уставка в пик защитная.
//
// Уставка владельца не захардкожена: правило запоминает её в ячейке
// base_setpoint (значения ячеек переживают рестарт wb-rules). Если человек
// меняет уставку в пике руками — это трактуется как ручное вмешательство:
// правило принимает новое значение за базовое и до конца текущего окна пика
// его не трогает (ячейка peak_yield хранит окно, в котором так случилось).
//
// Время считаем сами: Date.now() в UTC + TZ_OFFSET_MIN (Самара, UTC+4).
// Часовой пояс контроллера может быть Europe/Moscow — на него не опираемся.
//
// Движок wb-rules — ECMAScript 5.1, поэтому var и function.

var CFG = {
    dev: 'office-tariff-window',
    vd: 'wbsc_office2',                  // VD сценария термостата офиса
    peakSetpoint: 5,                     // защитная уставка в пике (минимум канала)
    baseFallback: 10,                    // если base_setpoint ещё не записан
    tzOffsetMin: 240,                    // Самара, UTC+4
    tickMs: 30 * 1000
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
function peakWindowKey(minutes, dayKey) {
    if (inRanges(minutes, [[8 * 60, 11 * 60]])) {
        return dayKey + '#08:00';
    }
    if (inRanges(minutes, [[20 * 60, 22 * 60]])) {
        return dayKey + '#20:00';
    }
    return '';
}

// Базовая уставка из ячейки VD. Пустая строка, мусор и ноль — «ещё не
// записана»: 0 законной уставкой офиса быть не может.
function baseOrDefault(value) {
    var n = Number(value);
    if (isFinite(n) && n > 0) {
        return n;
    }
    return CFG.baseFallback;
}

// Уставка, которую правило должно держать в этой зоне.
function setpointFor(zone, base, yielded) {
    if (zone === ZONE_PEAK && !yielded) {
        return CFG.peakSetpoint;
    }
    return base;
}

// Ближайшая граница смены уставки.
// Возвращает {minutes, back, backNow, tomorrow}. Границы после полуночи
// отдаются как «завтра» (minutes > 1440), иначе вечером витрина пустеет
// на два часа и выглядит как сбой расчёта.
function nextSwitch(minutes) {
    var backNow = zoneAt(minutes) !== ZONE_PEAK;
    var edges = [8 * 60, 11 * 60, 20 * 60, 22 * 60];
    for (var i = 0; i < edges.length; i++) {
        if (edges[i] > minutes) {
            return {
                minutes: edges[i],
                back: zoneAt(edges[i]) !== ZONE_PEAK,
                backNow: backNow,
                tomorrow: false
            };
        }
    }
    return {
        minutes: edges[0] + 1440,
        back: zoneAt(edges[0]) !== ZONE_PEAK,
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

defineVirtualDevice(CFG.dev, {
    title: 'Офис: тарифные зоны',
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

var state = {
    lastSetpoint: undefined,   // уставка, которую видели на прошлом тике
    lastReason: '',
    noScenario: false,         // внешний канал target_temperature не виден
    warnKey: ''                // чтобы не сыпать warning каждый тик
};

// Запись в VD только при изменении: иначе каждое тиканье публикует пакет
// в топик, и MQTT-триггер в HA срабатывает на каждое сообщение.
function setCell(control, value) {
    if (dev[CFG.dev + '/' + control] !== value) {
        dev[CFG.dev + '/' + control] = value;
    }
}

// Запись уставки в сценарий с проверкой: чужой контрол может отвергнуть
// значение (например, если владелец сузит temperatureLimits), и тогда
// витрина не должна показывать, что правило своё сделало.
function writeSetpoint(value) {
    dev[CFG.vd + '/target_temperature'] = value;
    var now = Number(dev[CFG.vd + '/target_temperature']);
    if (now !== value) {
        var key = CFG.vd + ':' + value;
        if (state.warnKey !== key) {
            state.warnKey = key;
            log.warning('офис по тарифу: сценарий не принял уставку ' + value +
                ' (на шине ' + now + ')');
        }
        return false;
    }
    state.warnKey = '';
    return true;
}

function tick() {
    var localMs = Date.now() + CFG.tzOffsetMin * 60000;
    var minutes = localMinutesOfDay(localMs);
    var key = dayKeyOf(localMs);

    // Внешний канал может исчезнуть (сценарий переименовали, шлейф отвалился).
    // Без проверки правило молча ретраило бы запись каждые 30 с, а витрина
    // показывала бы штатное состояние при неработающем управлении.
    var raw = dev[CFG.vd + '/target_temperature'];
    if (raw === undefined) {
        setCell('reason', 'нет сценария ' + CFG.vd);
        setCell('next_event', '');
        if (!state.noScenario) {
            state.noScenario = true;
            log.error('офис по тарифу: не найден ' + CFG.vd + '/target_temperature — ' +
                'понижение уставки не работает');
        }
        return;
    }
    if (state.noScenario) {
        state.noScenario = false;
        state.lastSetpoint = undefined;
        state.lastReason = '';
        log.info('офис по тарифу: сценарий снова виден, управление восстановлено');
    }

    // Числом, а не строкой: range-контрол может отдать '5', а сравнение
    // '5' === 5 ложно, и правило писало бы в чужой топик каждые 30 секунд.
    var setpoint = Number(raw);
    if (!isFinite(setpoint)) {
        setCell('reason', 'уставка сценария недостоверна: ' + raw);
        setCell('next_event', '');
        return;
    }

    // Ручной режим живёт до конца суток. Дата включения берётся из ячейки VD:
    // значения ячеек переживают рестарт wb-rules, а state в памяти — нет,
    // иначе первый тик после деплоя сбрасывал бы выбор пользователя.
    var manualDay = dev[CFG.dev + '/manual_day'];
    if (dev[CFG.dev + '/manual'] === true) {
        if (!manualDay) {
            setCell('manual_day', key);          // только что включили руками
        } else if (manualDay !== key) {
            setCell('manual', false);            // сутки сменились
            setCell('manual_day', '');
            log.info('офис по тарифу: ручной режим сброшен, новые сутки ' + key);
        }
    } else if (manualDay) {
        setCell('manual_day', '');               // выключили руками
    }

    var zone = zoneAt(minutes);
    var peakKey = peakWindowKey(minutes, key);
    var base = baseOrDefault(dev[CFG.dev + '/base_setpoint']);
    var yielded = peakKey !== '' && dev[CFG.dev + '/peak_yield'] === peakKey;

    // База: вне пика — то, что сейчас стоит на сценарии. В пике база не
    // обновляется, иначе защитные 5 °C стали бы «уставкой владельца».
    if (zone !== ZONE_PEAK && setpoint !== CFG.peakSetpoint) {
        base = setpoint;
        setCell('base_setpoint', String(setpoint));
    }

    // Ручная правка в пике: человек поменял уставку, пока правило дежурило.
    // Считается только настоящее изменение на глазах правила (было 10, стало
    // 12), а не «первый тик после рестарта»: там lastSetpoint ещё undefined,
    // и правило просто выставит защитную уставку.
    if (zone === ZONE_PEAK && !yielded &&
            state.lastSetpoint !== undefined &&
            state.lastSetpoint !== setpoint &&
            setpoint !== CFG.peakSetpoint) {
        base = setpoint;
        setCell('base_setpoint', String(setpoint));
        setCell('peak_yield', peakKey);
        yielded = true;
        log.info('офис по тарифу: уставка изменена руками в пике (' + setpoint +
            ' °C), до конца окна не понижаю');
    }

    var automatic = dev[CFG.dev + '/enabled'] !== false && dev[CFG.dev + '/manual'] !== true;
    var want;
    var reason;

    if (!automatic) {
        want = base;
        reason = dev[CFG.dev + '/enabled'] === false
            ? 'автоматика выключена'
            : 'ручной режим до конца суток';
    } else if (zone === ZONE_PEAK) {
        if (yielded) {
            want = base;
            reason = 'ручная правка в пике, уставку не меняю';
        } else {
            want = CFG.peakSetpoint;
            reason = 'пик тарифа: уставка ' + CFG.peakSetpoint + ' °C';
        }
    } else {
        want = base;
        reason = zone === ZONE_NIGHT ? 'ночь: уставка по термостату'
                                     : 'полупик: уставка по термостату';
    }

    setCell('zone', zone);
    setCell('heating_allowed', true);
    setCell('base_setpoint', String(base));
    setCell('setpoint_now', String(want));
    setCell('reason', reason);
    if (peakKey === '') {
        setCell('peak_yield', '');               // окно сменилось — правка исчерпана
    }

    var next = nextSwitch(minutes);
    setCell('next_event', (next.tomorrow ? 'завтра ' : '') +
        (next.back ? 'вернуть уставку ' + base + ' ' : 'понизить уставку до ' +
            CFG.peakSetpoint + ' ') + toTimeStr(next.minutes));

    state.lastSetpoint = setpoint;

    if (setpoint === want) {
        return;
    }
    if (!writeSetpoint(want)) {
        return;                                  // не принялось — попробуем на следующем тике
    }
    if (reason !== state.lastReason) {
        state.lastReason = reason;
        log.info('офис по тарифу: уставка ' + want + ' °C (' + reason + ')');
    }
}

setInterval(tick, CFG.tickMs);

// Как только автоматику включают переключателем или снимают ручной режим —
// приводим уставку в норму сразу, не дожидаясь ближайшего тика (до 30 с).
defineRule('office-tariff-window-immediate', {
    whenChanged: [
        CFG.dev + '/enabled',
        CFG.dev + '/manual'
    ],
    then: function () {
        tick();
    }
});

tick();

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
        state: state,
        PEAK: PEAK,
        SEMI: SEMI
    };
}
