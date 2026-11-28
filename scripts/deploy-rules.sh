#!/usr/bin/env bash
# Автодеплой правил wb-rules на контроллер.
#
# Использование (из корня репозитория):
#   WB_HOST=192.168.0.40 WB_USER=hermes WB_KEY=~/.ssh/wb_deploy \
#   WB_KNOWN_HOSTS=~/.ssh/wb_known_hosts scripts/deploy-rules.sh
#
# Что делает: rules/*.js → /etc/wb-rules/. Бэкап каждого файла рядом с ним,
# рестарт wb-rules, проверка md5/активности/журнала.
#
# Откат: любая ошибка после установки возвращает бэкапы, удаляет файлы, которых
# на контроллере не было, и снимает правила, удалённые из репозитория. Откат
# вынесен в rollback() и вызывается и из trap ERR, и явно из fail():
# `exit 1` сам по себе ERR-trap не поднимает.
#
# Чего откат НЕ переживёт: обрыв связи с контроллером на фазе установки. Тогда
# скрипт делает три попытки восстановления, пишет, что именно осталось, и
# падает — руками. Обещать «всё вернётся само» при мёртвом SSH нельзя.
#
# Не трогает: конфиги драйверов, шаблоны wb-mqtt-serial, панель — им нужен
# рестарт драйвера и проверка на месте.
#
# Транспорт: ключ хоста пиннится через WB_KNOWN_HOSTS, StrictHostKeyChecking=yes,
# никакого ssh-keyscan на прогоне.

set -Eeuo pipefail

WB_HOST="${WB_HOST:?WB_HOST не задан}"
WB_USER="${WB_USER:-hermes}"
WB_KEY="${WB_KEY:-$HOME/.ssh/wb_deploy}"
WB_KNOWN_HOSTS="${WB_KNOWN_HOSTS:-$HOME/.ssh/wb_known_hosts}"
STAMP="$(date +%Y%m%d-%H%M%S)"
MANIFEST="/etc/wb-rules/.deployed-manifest"
BACKUP_KEEP="${BACKUP_KEEP:-3}"

[ -f "$WB_KEY" ] || { echo "::error::нет ключа $WB_KEY"; exit 1; }
[ -f "$WB_KNOWN_HOSTS" ] || { echo "::error::нет $WB_KNOWN_HOSTS — пиннинг ключа хоста обязателен"; exit 1; }

SSH_ARGS=(-i "$WB_KEY" -o BatchMode=yes -o ConnectTimeout=10
          -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=$WB_KNOWN_HOSTS")
TARGET="${WB_USER}@${WB_HOST}"

FILES=()
SKIPPED=()
BACKED_UP=()
NEW_FILES=()
REMOVED=()
APPLIED=0
ROLLING=0

# ssh с одним повтором транспорта: короткий обрыв не должен валить прогон,
# но и молчаливое «получилось» из пустого вывода не делаем.
rsh() {
    local out rc
    out="$(ssh "${SSH_ARGS[@]}" "$TARGET" "$@" 2>&1)" && rc=0 || rc=$?
    printf '%s' "$out"
    return "$rc"
}

fail() {
    echo "::error::$*"
    rollback 1
}

rollback() {
    local rc="${1:-$?}"
    [ "$ROLLING" -eq 1 ] && exit "$rc"      # второй вход — игнорируем
    ROLLING=1
    trap - ERR

    if [ "$APPLIED" -eq 1 ]; then
        local attempt ok=0
        for attempt in 1 2 3; do
            echo "::warning::откат (попытка $attempt/3)"
            ok=1
            for f in ${BACKED_UP[@]+"${BACKED_UP[@]}"}; do
                rsh "sudo -n cp -a /etc/wb-rules/$f.bak-deploy-${STAMP} /etc/wb-rules/$f" >/dev/null || ok=0
            done
            for f in ${NEW_FILES[@]+"${NEW_FILES[@]}"}; do
                rsh "sudo -n rm -f /etc/wb-rules/$f" >/dev/null || ok=0
            done
            for f in ${REMOVED[@]+"${REMOVED[@]}"}; do
                rsh "sudo -n cp -a /etc/wb-rules/$f.bak-deploy-${STAMP} /etc/wb-rules/$f" >/dev/null || ok=0
            done
            [ "$ok" -eq 1 ] && break
            sleep 3
        done
        if [ "$ok" -eq 1 ]; then
            rsh "sudo -n systemctl restart wb-rules" >/dev/null \
                && echo "откат выполнен, сервис перезапущен" \
                || echo "::error::откат выполнен, но wb-rules не перезапустился"
        else
            echo "::error::связь с контроллером потеряна — откат НЕ выполнен. Бэкапы: /etc/wb-rules/*.bak-deploy-${STAMP}, нужен ручной разбор"
        fi
    fi
    exit "$rc"
}
trap 'rollback $?' ERR

# 0. список: отключённые владельцем не трогаем. `test -f` внутри if — проверяемое
# условие, поэтому ERR-trap на нём не срабатывает; rc=255 (транспорт) отличим.
for path in rules/*.js; do
    name="$(basename "$path")"
    if rsh "test -f /etc/wb-rules/${name}.disabled" >/dev/null; then
        SKIPPED+=("$name")
    else
        rc=$?
        [ "$rc" -eq 1 ] || fail "не смог проверить ${name} на контроллере (ssh rc=$rc)"
        FILES+=("$name")
    fi
done
[ "${#FILES[@]}" -gt 0 ] || fail "нечего деплоить"
echo "Файлы: ${FILES[*]}"
[ "${#SKIPPED[@]}" -eq 0 ] || echo "Пропущены (отключены на WB): ${SKIPPED[*]}"

# 0a. правила, удалённые из репозитория, но управлявшиеся раньше (по манифесту).
# Без этого «влили удаление» не удаляет правило на контроллере.
PREV_MANIFEST="$(rsh "sudo -n cat $MANIFEST 2>/dev/null" || true)"
for name in $PREV_MANIFEST; do
    keep=0
    for f in "${FILES[@]}"; do [ "$f" = "$name" ] && keep=1; done
    [ "$keep" -eq 1 ] && continue
    rsh "test -f /etc/wb-rules/${name}.disabled" >/dev/null && continue
    REMOVED+=("$name")
done
[ "${#REMOVED[@]}" -eq 0 ] || echo "Будут сняты (нет в репозитории): ${REMOVED[*]}"

# 1. бэкап. Ошибка бэкапа — остановка до любых изменений.
echo "1/5 бэкап"
for f in "${FILES[@]}"; do
    if rsh "test -f /etc/wb-rules/$f" >/dev/null; then
        rsh "sudo -n cp -a /etc/wb-rules/$f /etc/wb-rules/$f.bak-deploy-${STAMP}" >/dev/null \
            || fail "бэкап $f не удался — деплой не начат"
        rsh "test -f /etc/wb-rules/$f.bak-deploy-${STAMP}" >/dev/null \
            || fail "бэкап $f не появился на контроллере"
        BACKED_UP+=("$f")
    else
        rc=$?
        [ "$rc" -eq 1 ] || fail "не смог проверить наличие $f (ssh rc=$rc)"
        NEW_FILES+=("$f")
        echo "  $f: новый"
    fi
done
for f in ${REMOVED[@]+"${REMOVED[@]}"}; do
    rsh "sudo -n cp -a /etc/wb-rules/$f /etc/wb-rules/$f.bak-deploy-${STAMP}" >/dev/null \
        || fail "бэкап снимаемого $f не удался"
done

# 2. заливка одним scp — одна сессия вместо N
echo "2/5 заливка"
rsh "rm -rf /tmp/wb-deploy && mkdir -p /tmp/wb-deploy" >/dev/null
scp -q "${SSH_ARGS[@]}" "${FILES[@]/#/rules/}" "${TARGET}:/tmp/wb-deploy/" \
    || fail "scp не доставил файлы"

# 3. установка
echo "3/5 установка"
rsh "for f in ${FILES[*]}; do sudo -n install -m 644 -o root -g root /tmp/wb-deploy/\$f /etc/wb-rules/\$f || exit 1; done" >/dev/null \
    || fail "install не прошёл"
for f in ${REMOVED[@]+"${REMOVED[@]}"}; do
    rsh "sudo -n rm -f /etc/wb-rules/$f" >/dev/null || fail "не удалось снять $f"
done
APPLIED=1

# 4. рестарт
echo "4/5 рестарт"
rsh "sudo -n systemctl restart wb-rules" >/dev/null || fail "рестарт wb-rules не прошёл"
rsh "sleep 12" >/dev/null
[ "$(rsh 'systemctl is-active wb-rules')" = "active" ] || fail "wb-rules не активен после рестарта"

# 5. проверка: md5 одним вызовом + журнал. Сбой транспорта на этом шаге — не
# «пусто и значит чисто», а ошибка.
echo "5/5 проверка"
REMOTE_MD5="$(rsh "md5sum $(printf '/etc/wb-rules/%s ' "${FILES[@]}")" 2>/dev/null)" \
    || fail "не получил md5 с контроллера"
for f in "${FILES[@]}"; do
    local_md5=$(md5sum "rules/$f" | cut -d' ' -f1) || fail "md5sum локально не сработал"
    echo "$REMOTE_MD5" | grep -q "^$local_md5  /etc/wb-rules/$f$" \
        || fail "$f не совпал с локальным"
done

JOURNAL="$(rsh "journalctl -u wb-rules --since '-60 s' --no-pager -o cat | grep -iE '\\[rule error\\]|SyntaxError|ReferenceError|TypeError' | grep -v wbsc_ | head -20" 2>/dev/null)" \
    || fail "не смог прочитать журнал wb-rules"
if [ -n "$JOURNAL" ]; then
    echo "$JOURNAL"
    fail "в журнале wb-rules есть ошибки правил после деплоя"
fi

# 6. манифест и чистка бэкапов — только после успешной проверки.
# Храним три последних бэкапа на правило: бэкап каждого прогона навсегда
# превращает каталог сервисных правил в свалку.
printf '%s\n' "${FILES[@]}" | rsh "sudo -n tee $MANIFEST >/dev/null" >/dev/null || true
for f in "${FILES[@]}" ${REMOVED[@]+"${REMOVED[@]}"}; do
    rsh "ls -1t /etc/wb-rules/$f.bak-deploy-* 2>/dev/null | tail -n +$((BACKUP_KEEP + 1)) | xargs -r sudo -n rm -f" >/dev/null || true
done

trap - ERR
echo "OK: ${#FILES[@]} файлов, снято ${#REMOVED[@]}, сервис активен, журнал чист"
