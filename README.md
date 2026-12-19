# VertaFlux

[English](README.en.md) · [Версия 1.23.16](VERSION) · [Журнал изменений](CHANGELOG.md)

![VertaFlux](docs/assets/vertaflux-cover.jpg)

VertaFlux управляет личным или командным прокси-сервером. Администратор создаёт пользователя,
выбирает для него протоколы и выдаёт одну ссылку подписки или QR-код. Панель управляет
NaiveProxy, Mieru, Hysteria2 и VLESS REALITY / XHTTP. OpenFlux включается отдельно.

```mermaid
flowchart LR
    admin["Администратор"] --> panel["VertaFlux"]
    panel --> profile["Профиль и ссылка подписки"]
    profile --> device["Устройство пользователя"]
    device --> entry["Прокси на VPS"]
    entry --> internet["Интернет"]
    entry -. "При включённом каскаде" .-> exit["Выходной VPS"]
    exit --> internet
```

## Установка

| Система | Версии |
| --- | --- |
| Debian | 11, 12, 13 |
| Ubuntu | 20.04, 22.04, 24.04 |

Установщик рассчитан на VPS с архитектурой **amd64**. Направьте A-запись основного домена
на публичный IPv4 сервера. Для внешнего входа и отдельного адреса подписок при необходимости
создайте `panel.example.com` и `sub.example.com`. Через SSH можно открыть панель без отдельного
домена для неё.

```bash
git clone --branch main https://github.com/arivano81/Panel-Naive-Mieru.git
cd Panel-Naive-Mieru
sudo bash install.sh
```

Мастер спросит домен, адрес электронной почты для TLS и параметры доступа. Адрес панели,
учётные данные и итог проверки находятся в `/root/vertaflux-install-report.txt`.
В режиме SSH-only откройте туннель `ssh -L 3000:127.0.0.1:3000 root@vpn.example.com`
и зайдите на `http://localhost:3000/`. При внешнем доступе используйте адрес из отчёта.

## Обновление

Откройте **Обновления** и нажмите **Обновить** в карточке нужного компонента.
Кнопка появляется при наличии более новой совместимой сборки из каталога VertaFlux.
Подтверждение показывает затрагиваемую службу. Панель сверяет SHA-256 и обновляет один
компонент за раз. Перед обновлением OpenFlux остановите его активные профили.

| Команда | Когда использовать |
| --- | --- |
| `sudo bash update.sh` | Обычное обновление с подтверждением. Возможны перезапуски служб. |
| `sudo bash update.sh --panel-only -y` | Обновление веб-панели во время работы VPN. |
| `sudo bash update.sh --dry-run` | Просмотр запланированных изменений. |
| `sudo bash update.sh --status` / `--doctor` | Состояние установки и диагностика. |
| `sudo bash update.sh --rollback [ID]` | Восстановление панели из резервной копии. ID берётся из `--status`. |
| `sudo bash update.sh --repair` | Восстановление конфигурации служб. |
| `sudo bash update.sh --expose <домен>` / `--ssh-only` | Изменение режима доступа. |
| `bash update.sh --help` | Полный список вариантов, включая `--force`. |

## Документация

- [Руководство администратора](docs/admin-guide.md)
- [Типичные ошибки и восстановление доступа через recover_access.sh](docs/troubleshooting.md)
- [Переход со старой панели Mieru](docs/legacy-mieru-migration.md)
- [SECURITY.md](SECURITY.md) · [План развития](ROADMAP.md) · [Лицензия MIT](LICENSE)

[Родительский проект](https://github.com/cwash797-cmd/Panel-Naive-Mieru-by-RIXXX)
