#!/usr/bin/env bash
# Автодеплой правил wb-rules на контроллер.
#
# Использование (из корня репозитория):
#   WB_HOST=192.168.0.40 WB_USER=hermes WB_KEY=~/.ssh/wb_deploy scripts/deploy-rules.sh
#
# Что делает: rules/*.js → /etc/wb-rules/, бэкапы рядом с файлами, рестарт
# wb-rules, проверка md5/активности/журнала. Любая ошибка — откат на бэкапы
# этого прогона и код возврата 1.
#
# Не трогает: конфиги драйверов, шаблоны wb-mqtt-serial, панель — они требуют
# рестарта драйвера и проверки на месте, это не «положил файл и забыл».

set -euo pipefail

WB_HOST="${WB_HOST:?WB_HOST не задан}"
WB_USER="${WB_USER:-hermes}"
WB_KEY="${WB_KEY:-$HOME/.ssh/wb_deploy}"
STAMP="$(date +%Y%m%d-%H%M%S)"

SSH="ssh -i ${WB_KEY} -o BatchMode=yes -o ConnectTimeout=10 ${WB_USER}@${WB_HOST}"
SCP="scp -i ${WB_KEY} -o BatchMode=yes"

# Деплоим только правила, которые на контроллере живут под этим именем.
# Файл, отключённый владельцем (`<имя>.js.disabled`), не включаем: репозиторий
# хранит и выключенные правила, и автодеплой не должен их оживлять.
FILES=()
SKIPPED=()
for f in rules/*.js; do
    name="$(basename "$f")"
    if $SSH "test -f /etc/wb-rules/${name}.disabled"; then
        SKIPPED+=("$name")
    else
        FILES+=("$name")
    fi
done

[ "${#FILES[@]}" -gt 0 ] || { echo "::error::нечего деплоить"; exit 1; }
echo "Файлы: ${FILES[*]}"
[ "${#SKIPPED[@]}" -eq 0 ] || echo "Пропущены (отключены на WB): ${SKIPPED[*]}"

echo "1/5 бэкап на контроллере"
for f in "${FILES[@]}"; do
    $SSH "sudo -n cp -a /etc/wb-rules/$f /etc/wb-rules/$f.bak-deploy-${STAMP} 2>/dev/null || true"
done

echo "2/5 заливка в /tmp/wb-deploy"
$SSH "rm -rf /tmp/wb-deploy && mkdir -p /tmp/wb-deploy"
for f in "${FILES[@]}"; do
    $SCP "rules/$f" "${WB_USER}@${WB_HOST}:/tmp/wb-deploy/$f" >/dev/null
done

echo "3/5 установка под root"
$SSH "for f in ${FILES[*]}; do sudo -n install -m 644 -o root -g root /tmp/wb-deploy/\$f /etc/wb-rules/\$f; done"

echo "4/5 рестарт"
$SSH "sudo -n systemctl restart wb-rules && sleep 12 && systemctl is-active wb-rules"

echo "5/5 проверка"
FAIL=0
for f in "${FILES[@]}"; do
    local_md5=$(md5sum "rules/$f" | cut -d' ' -f1)
    remote_md5=$($SSH "md5sum /etc/wb-rules/$f | cut -d' ' -f1")
    if [ "$local_md5" != "$remote_md5" ]; then
        echo "::error::$f не совпал: $local_md5 != $remote_md5"
        FAIL=1
    fi
done

# Только ошибки правил. В журнале постоянно живут две безобидные строки:
# «metrics: disable exposing PSI» (нет cgroup-файла на этой прошивке) и
# предупреждения frontend про wbsc_* — они не про наш код.
JOURNAL_FILTER="grep -iE '\\[rule error\\]|SyntaxError|ReferenceError|TypeError' | grep -v 'wbsc_'"
ERRS=$($SSH "journalctl -u wb-rules --since '-60 s' --no-pager -o cat | ${JOURNAL_FILTER} | wc -l" || true)
if [ "${ERRS:-0}" -gt 0 ]; then
    echo "::error::в журнале wb-rules $ERRS ошибок правил после деплоя"
    $SSH "journalctl -u wb-rules --since '-60 s' --no-pager -o cat | ${JOURNAL_FILTER} | tail -5" || true
    FAIL=1
fi

if [ "$FAIL" -ne 0 ]; then
    echo "::warning::откат на бэкапы ${STAMP}"
    for f in "${FILES[@]}"; do
        $SSH "sudo -n cp -a /etc/wb-rules/$f.bak-deploy-${STAMP} /etc/wb-rules/$f 2>/dev/null || true"
    done
    $SSH "sudo -n systemctl restart wb-rules || true"
    exit 1
fi

echo "OK: ${#FILES[@]} файлов, сервис активен, журнал чист"
