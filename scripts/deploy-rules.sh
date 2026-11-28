#!/usr/bin/env bash
# Автодеплой правил wb-rules на контроллер.
#
# Использование (из корня репозитория):
#   WB_HOST=192.168.0.40 WB_USER=hermes WB_KEY=~/.ssh/wb_deploy \
#   WB_KNOWN_HOSTS=~/.ssh/wb_known_hosts scripts/deploy-rules.sh
#
# Что делает: rules/*.js → /etc/wb-rules/, бэкап рядом с файлом, рестарт
# wb-rules, проверка md5/активности/журнала.
#
# Откат — инвариант: любая ошибка после начала установки возвращает бэкапы и
# перезапускает сервис. За это отвечает trap на ERR, а не отдельная ветка в
# конце: падение на середине (обрыв SSH, отказ sudo, нет места) тоже откатывает.
#
# Не трогает: конфиги драйверов, шаблоны wb-mqtt-serial, панель — им нужен
# рестарт драйвера и проверка на месте.
#
# Транспорт: ключ хоста берётся из WB_KNOWN_HOSTS (пиннинг), а не через
# ssh-keyscan на каждом прогоне; StrictHostKeyChecking=yes.

set -Eeuo pipefail

WB_HOST="${WB_HOST:?WB_HOST не задан}"
WB_USER="${WB_USER:-hermes}"
WB_KEY="${WB_KEY:-$HOME/.ssh/wb_deploy}"
WB_KNOWN_HOSTS="${WB_KNOWN_HOSTS:-$HOME/.ssh/wb_known_hosts}"
STAMP="$(date +%Y%m%d-%H%M%S)"

[ -f "$WB_KEY" ] || { echo "::error::нет ключа $WB_KEY"; exit 1; }
[ -f "$WB_KNOWN_HOSTS" ] || { echo "::error::нет $WB_KNOWN_HOSTS — пиннинг ключа хоста обязателен"; exit 1; }

SSH_OPTS=(-i "$WB_KEY" -o BatchMode=yes -o ConnectTimeout=10
          -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$WB_KNOWN_HOSTS")
SSH="ssh ${SSH_OPTS[*]} ${WB_USER}@${WB_HOST}"
SCP="scp ${SSH_OPTS[*]}"

FILES=()
SKIPPED=()
BACKED_UP=()
NEW_FILES=()

fail() {
    echo "::error::$*"
    rollback 1
}

# Откат: что успели забэкапить — вернуть, сервис перезапустить.
# Вызывается и из trap ERR, и из fail(): `exit 1` сам по себе ERR-trap не
# поднимает, поэтому явный выход обязан идти через откат.
rollback() {
    local rc="${1:-$?}"
    trap - ERR
    if [ "${#BACKED_UP[@]}" -gt 0 ]; then
        echo "::warning::откат правил из бэкапов ${STAMP}"
        for f in "${BACKED_UP[@]}"; do
            $SSH "sudo -n cp -a /etc/wb-rules/$f.bak-deploy-${STAMP} /etc/wb-rules/$f" \
                || echo "::error::не удалось вернуть $f — нужен ручной разбор"
        done
    fi
    # Новые файлы откатывать нечем — их просто убираем, иначе сломанное
    # правило останется лежать на контроллере после «неудачного» деплоя.
    for f in "${NEW_FILES[@]}"; do
        $SSH "sudo -n rm -f /etc/wb-rules/$f" \
            || echo "::error::не удалось удалить новый $f — нужен ручной разбор"
    done
    if [ "${#BACKED_UP[@]}" -gt 0 ] || [ "${#NEW_FILES[@]}" -gt 0 ]; then
        $SSH "sudo -n systemctl restart wb-rules" \
            || echo "::error::сервис не перезапустился после отката"
    fi
    exit "$rc"
}
trap 'rollback $?' ERR

# 0. какие правила деплоим. Код 255 у ssh — сбой транспорта, а не «файла нет»:
# на нём нельзя решать, включено правило или отключено владельцем.
# Внутри if код возврата — проверяемое условие, поэтому ERR-trap на нём не
# срабатывает; set +e тут не годится: trap ERR стреляет и без -e.
for path in rules/*.js; do
    name="$(basename "$path")"
    if $SSH "test -f /etc/wb-rules/${name}.disabled"; then
        SKIPPED+=("$name")
    else
        rc=$?
        case "$rc" in
            1) FILES+=("$name") ;;
            *) fail "не смог проверить ${name} на контроллере (ssh rc=$rc)" ;;
        esac
    fi
done

[ "${#FILES[@]}" -gt 0 ] || fail "нечего деплоить"
echo "Файлы: ${FILES[*]}"
[ "${#SKIPPED[@]}" -eq 0 ] || echo "Пропущены (отключены на WB): ${SKIPPED[*]}"

# 1. бэкап существующих файлов. Ошибка бэкапа — остановка до изменений,
# иначе откатывать будет нечего.
echo "1/5 бэкап"
for f in "${FILES[@]}"; do
    if $SSH "test -f /etc/wb-rules/$f"; then
        $SSH "sudo -n cp -a /etc/wb-rules/$f /etc/wb-rules/$f.bak-deploy-${STAMP}" \
            || fail "бэкап $f не удался — деплой не начат"
        $SSH "test -f /etc/wb-rules/$f.bak-deploy-${STAMP}" \
            || fail "бэкап $f не появился на контроллере"
        BACKED_UP+=("$f")
    else
        exists=$?
        case "$exists" in
            1) echo "  $f: на контроллере нет, будет установлен как новый"; NEW_FILES+=("$f") ;;
            *) fail "не смог проверить наличие $f (ssh rc=$exists)" ;;
        esac
    fi
done

# 2. заливка
echo "2/5 заливка"
$SSH "rm -rf /tmp/wb-deploy && mkdir -p /tmp/wb-deploy"
for f in "${FILES[@]}"; do
    $SCP "rules/$f" "${WB_USER}@${WB_HOST}:/tmp/wb-deploy/$f" >/dev/null
done

# 3. установка под root
echo "3/5 установка"
$SSH "for f in ${FILES[*]}; do sudo -n install -m 644 -o root -g root /tmp/wb-deploy/\$f /etc/wb-rules/\$f || exit 1; done"

# 4. рестарт
echo "4/5 рестарт"
$SSH "sudo -n systemctl restart wb-rules"
$SSH "sleep 12"
[ "$($SSH 'systemctl is-active wb-rules')" = "active" ] || fail "wb-rules не активен после рестарта"

# 5. проверка
echo "5/5 проверка"
for f in "${FILES[@]}"; do
    local_md5=$(md5sum "rules/$f" | cut -d' ' -f1)
    remote_md5=$($SSH "md5sum /etc/wb-rules/$f | cut -d' ' -f1")
    [ "$local_md5" = "$remote_md5" ] || fail "$f не совпал: $local_md5 != $remote_md5"
done

# Только ошибки правил: вечные «metrics PSI» и предупреждения frontend про
# wbsc_* — не про наш код.
# Без `|| true` внутри фильтра: оно превращает «A | B || true | wc -l» в
# «(A|B) || (true|wc -l)», и на успехе счётчик не печатается вовсе.
JOURNAL_FILTER="grep -iE '\[rule error\]|SyntaxError|ReferenceError|TypeError' | grep -v 'wbsc_'"
ERRS=$($SSH "journalctl -u wb-rules --since '-60 s' --no-pager -o cat | ${JOURNAL_FILTER} | wc -l" || true)
ERRS="$(echo "${ERRS:-0}" | tr -dc '0-9')"
ERRS="${ERRS:-0}"
if [ "$ERRS" -gt 0 ]; then
    $SSH "journalctl -u wb-rules --since '-60 s' --no-pager -o cat | ${JOURNAL_FILTER} | tail -5" || true
    fail "в журнале wb-rules $ERRS ошибок правил после деплоя"
fi

trap - ERR
echo "OK: ${#FILES[@]} файлов, сервис активен, журнал чист"
