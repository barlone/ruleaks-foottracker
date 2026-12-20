# Воркеры через WireGuard и ретранслятор

`[workers] transport = wireguard`: воркеры dsStalkerWorker попадают на сайт только через туннель. Сайт не знает их
адресов, воркеры — адреса сайта. Проект и обоснование — `D:\PyProjs\dsStalkerWorker\docs\wireguard.md`, код —
`apps/server/src/workers-wg.ts`, `worker-listener.ts`, `worker-api.ts`.

```
 воркер (dswg, 10.78.a.b)        ретранслятор (VDS)                     LXC сайта (за NAT гипервизора)
 ──UDP──► <IP ретранслятора>:51821 ──DNAT 10.79.0.1:51821──► wgr ──► wgw 10.78.0.1:51821
                                    MASQUERADE → 10.79.0.2           └─ сайт: API воркеров 10.78.0.1:8090
                                    wg0 10.79.0.2 ◄── туннель wgr держит LXC (keepalive) ──┘
```

| Подсеть | Где | Что |
|---|---|---|
| `10.77.0.0/24` | `wg0` в LXC | каналы выхода ArchiveBox — не меняются |
| `10.79.0.0/30` | `wgr` в LXC ↔ `wg0` ретранслятора | `.1` — LXC, `.2` — ретранслятор |
| `10.78.0.0/16` | `wgw` в LXC | `10.78.0.1` — сайт, `10.78.1.0`–`10.78.254.255` — воркеры, `10.78.255.*` — ключи входа приглашений |

Ретранслятор знает адреса воркеров и гипервизора, но не ключи: трафик воркер ↔ сайт он видит только шифрованным.
Это отдельный VDS, а не узел канала выхода: адрес ретранслятора попадает в каждое приглашение, и узел канала стал бы
связан с проектом.

Файлы:

| Файл | Куда |
|---|---|
| `relay/wg0.conf.example` | ретранслятор, `/etc/wireguard/wg0.conf` |
| `relay/relay.nft` | ретранслятор, `/etc/nftables.conf` |
| `relay/99-dsstalker-relay.conf` | ретранслятор, `/etc/sysctl.d/` |
| `lxc/wgr.conf.example` | LXC, `/etc/wireguard/wgr.conf` |
| `lxc/wgw.conf.example` | LXC, `/etc/wireguard/wgw.conf` |
| `lxc/dsstalker-wgw-sync` | LXC, `/usr/local/sbin/` (755) |
| `lxc/dsstalker-wgw-sync.service`, `.path` | LXC, `/etc/systemd/system/` |
| `lxc/wg-workers-input.nft` | LXC, `/etc/nftables.d/` |

## 1. Ретранслятор (Debian 13)

Минимальный VDS у другого провайдера, чем узлы каналов, без PTR с именем проекта; ничего другого на нём нет.

```bash
apt update && apt install -y wireguard-tools nftables
install -d -m 700 /etc/wireguard
(umask 077; wg genkey > /etc/wireguard/relay.key)
wg pubkey < /etc/wireguard/relay.key | tee /etc/wireguard/relay.pub     # → в wgr.conf LXC
ip -br addr                                                            # имя внешнего интерфейса → WAN в relay.nft
ss -ltnp | grep sshd                                                   # порт → SSH_PORT в relay.nft
```

`/etc/wireguard/wg0.conf` — по `relay/wg0.conf.example` (ключ LXC — шаг 2), затем:

```bash
install -m 644 99-dsstalker-relay.conf /etc/sysctl.d/ && sysctl --system | grep ip_forward
install -m 755 relay.nft /etc/nftables.conf      # сначала поправьте HYPERVISOR_IP, WAN, SSH_PORT
nft -c -f /etc/nftables.conf && systemctl enable --now nftables && systemctl restart nftables
systemctl enable --now wg-quick@wg0
```

Не закрывайте текущую SSH-сессию, пока не проверите вход в новой: ошибка в `SSH_PORT` закроет доступ.

## 2. LXC сайта

Ключи (wireguard-tools там уже есть — ради каналов выхода):

```bash
(umask 077; wg genkey > /etc/wireguard/wgr.key; wg genkey > /etc/wireguard/wgw.key)
wg pubkey < /etc/wireguard/wgr.key | tee /etc/wireguard/wgr.pub      # → в wg0.conf ретранслятора
wg pubkey < /etc/wireguard/wgw.key | tee /etc/wireguard/wgw.pub      # → config.ini сайта: [workers] wg-public-key
```

Туннель к ретранслятору — `/etc/wireguard/wgr.conf` по `lxc/wgr.conf.example`, затем:

```bash
systemctl enable --now wg-quick@wgr
wg show wgr latest-handshakes        # не 0 — туннель есть
ping -c 2 10.79.0.2
```

Интерфейс воркеров, синхронизация пиров и фильтр (из корня репозитория сайта; `<пользователь сайта>` — от кого
работает служба сайта):

```bash
install -d -o <пользователь сайта> -g <пользователь сайта> -m 755 /var/lib/dsstalker-wg
install -m 755 deploy/workers-wireguard/lxc/dsstalker-wgw-sync /usr/local/sbin/
install -m 644 deploy/workers-wireguard/lxc/dsstalker-wgw-sync.service deploy/workers-wireguard/lxc/dsstalker-wgw-sync.path /etc/systemd/system/
install -m 644 deploy/workers-wireguard/lxc/wg-workers-input.nft /etc/nftables.d/
install -m 600 deploy/workers-wireguard/lxc/wgw.conf.example /etc/wireguard/wgw.conf
nft -f /etc/nftables.d/wg-workers-input.nft
systemctl daemon-reload
systemctl enable --now wg-quick@wgw dsstalker-wgw-sync.path
ip -br addr show wgw                 # 10.78.0.1/16
```

`/etc/nftables.conf` LXC должен подключать `/etc/nftables.d/*.nft` (так уже сделано для фильтров ArchiveBox).

Проверка пересылки: с любой машины `echo test | nc -u -w1 <IP ретранслятора> 51821`, в LXC в это время
`tcpdump -ni wgr udp port 51821` — пакет пришёл от `10.79.0.2`.

## 3. Сайт

1. Миграция `20261220120000_workers-wireguard` (`npm run db -- manual …` → применить к базе).
2. `config.ini`:

   ```ini
   [config]
   workers = true

   [workers]
   transport = wireguard
   wg-public-key = <содержимое /etc/wireguard/wgw.pub>
   relays = <IP ретранслятора>:51821
   wg-peers-file = /var/lib/dsstalker-wg/wgw-peers.conf
   ; шлюз напрямую, мимо ретранслятора (шлюз видит адреса воркеров); пусто — через туннель и сайт
   gateway-url = https://<публичный адрес шлюза>
   ```

3. Перезапуск сайта. В журнале: «воркеры: маршруты /worker/v1 в туннеле (10.78.0.1:8090)», «воркеры: слушатель в
   туннеле 10.78.0.1:8090», «wgw: файл пиров обновлён». Если wgw ещё не поднят, слушатель пробует снова каждые 15 с.
   В юнит сайта можно добавить `After=wg-quick@wgw.service` и `Wants=wg-quick@wgw.service`.
4. `location /worker/` в nginx больше не нужен: на публичном адресе маршрутов воркеров нет (ответ 404).
5. Окно «Воркеры» выдаёт приглашение `dsw1.…` вместо кода; привязки, сделанные по https, нужно повторить.

## Если что-то не так

| Что видно | Где смотреть |
|---|---|
| `wg show wgr` — нет рукопожатия | на ретрансляторе `wg show`, `nft list ruleset` (UDP 51820 с адреса гипервизора), `HYPERVISOR_IP` |
| пакеты к :51821 не доходят до `wgr` | `sysctl net.ipv4.ip_forward`, `WAN` в relay.nft, `nft list table ip relay_nat` |
| воркер не привязывается | `journalctl -u dsstalker-wgw-sync` (файл не применён?), `wg show wgw peers` — есть ли ключ входа приглашения |
| «строка N отклонена» | файл пиров не прошёл проверку — сайт и скрипт расходятся в подсети (`PREFIX`) |
