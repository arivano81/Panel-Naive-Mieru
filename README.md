# VertaFlux

[English](README.en.md) · [Версия 1.23.22](VERSION) · [Журнал изменений](CHANGELOG.md)

![VertaFlux](docs/assets/vertaflux-cover.jpg)

VertaFlux — веб-панель для личного или командного прокси-сервера. Создайте пользователя,
выберите протоколы и выдайте одну ссылку подписки или QR-код. Панель поддерживает NaiveProxy,
Mieru, Hysteria2 и VLESS REALITY / XHTTP. OpenFlux включается отдельно.

[Установка](#установка) · [Обновление](#обновление) · [Решения типичных ошибок](docs/troubleshooting.md)

## Как это работает

```mermaid
flowchart LR
    panel["Панель VertaFlux"] -->|Подписка или QR| client["Клиент"]
    panel -.->|Настройки| entry["Прокси-службы VPS"]
    client ==>|Подключение| entry
    entry ==>|Прямой выход| internet["Интернет"]
    entry -.->|Каскад| exit["Выходной VPS"]
    exit ==> internet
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
В карточке Caddy можно включить [сохранение активных NaiveProxy-подключений](docs/caddy-handover.md).

![Раздел обновлений VertaFlux с версиями, кнопками обновления и предупреждениями о перезапуске](docs/assets/vertaflux-updates.jpg)
*Раздел «Обновления» с примером доступных обновлений Mita и Hysteria2.*

| Команда | Когда использовать |
| --- | --- |
| `sudo bash update.sh` | Обычное обновление с подтверждением. Возможны перезапуски служб. |
| `sudo bash update.sh --panel-only -y` | Обновление веб-панели во время работы VPN. |
| `sudo bash update.sh --dry-run` | Просмотр запланированных изменений. |
| `sudo bash update.sh --status` / `--doctor` | Состояние установки и диагностика. |
| `sudo bash update.sh --rollback [ID]` | Восстановление из резервной копии с перезапуском служб. ID берётся из `--status`. |
| `sudo bash update.sh --repair` | Восстановление конфигурации служб. |
| `sudo bash update.sh --expose <домен>` / `--ssh-only` | Изменение режима доступа. |
| `bash update.sh --help` | Полный список вариантов, включая `--force`. |

## Документация

- [Руководство администратора](docs/admin-guide.md)
- [Диагностика и восстановление доступа через recover_access.sh](docs/troubleshooting.md) · [Ошибка REALITY в Karing](docs/troubleshooting.md#karing-и-vless-reality)
- [Переход со старой панели Mieru](docs/legacy-mieru-migration.md)
- [Ревизия функций и проверок](docs/feature-review.md)
- [SECURITY.md](SECURITY.md) · [План развития](ROADMAP.md) · [Лицензия MIT](LICENSE)

[Родительский проект](https://github.com/cwash797-cmd/Panel-Naive-Mieru-by-RIXXX)
