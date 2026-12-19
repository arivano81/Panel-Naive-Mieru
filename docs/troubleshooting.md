# Диагностика VertaFlux

[English](#english) · [На главную](../README.md)

| Симптом | Проверка и действия |
| --- | --- |
| Панель недоступна | Для SSH-only откройте туннель к порту 3000 и проверьте `pm2 status`. Для публичного доступа проверьте точный адрес из отчёта, DNS, сертификат и `systemctl status caddy-naive`. |
| Потерян пароль | Данные первой установки записаны в `/root/vertaflux-install-report.txt`. Чтобы сменить пароль панели или HTTP Basic Auth, запустите `sudo bash /opt/panel-naive-mieru/scripts/recover_access.sh`. |
| Клиенту не подходит профиль | Проверьте раздел **Диагностика → Проверка подключения клиента**, включённые протоколы, срок действия и квоту. После изменения портов обновите подписку. Для Mieru сверяйте и порт, и транспорт TCP/UDP. |
| Karing пишет `reality verification failed` | [Включите поддержку Reality-X25519MLKEM768 в нужной подписке](#karing-и-vless-reality). |
| Xray или Hysteria2 в состоянии failed | Проверьте `journalctl -u xray -n 50` или `journalctl -u hysteria-server -n 50`. При ошибке TLS проверьте действительность сертификата, путь к ключу и доступ пользователя службы к обоим файлам. |
| Hysteria2 пишет `0x0` или `:0` | Сопоставьте запись с реальным запросом в клиенте. Закрытие с `0x0` после успешной передачи обычно штатное. Повторяющийся `:0` при неудачном запросе требует проверки профиля и версии клиента. |
| Сбой обновления компонента | Состояние задачи есть на вкладке **Обновления**, подробности доступны через SSH командой `journalctl -u vertaflux-panel-update.service -n 80`. Если восстановление не прошло, проверьте путь к резервной копии в журнале. |
| Каскад отвечает с перебоями | Проверьте **Настройки → Каскад → Проверить статус** и `journalctl -u redsocks -u mieru -n 80`. Значения `conn_max` и `LimitNOFILE` помогают отличить перегрузку реле от сбоя на выходном узле. |

`sudo bash update.sh --doctor` проверяет установленную панель и службы. Скачиваемый отчёт
доступен в разделе **Диагностика** панели. Сведения о сборках есть в [документе о поставке](supply-chain.md).
**Режим обслуживания** блокирует изменения пользователей и настроек на время работ.

### Karing и VLESS REALITY

Если Karing показывает `reality verification failed` с Xray-core 26.9.8 или новее,
включите поддержку гибридного обмена ключами для подписки.

1. В Karing откройте **Мои профили** и выберите редактирование подписки VertaFlux.
2. Включите **Поддержка [Reality-X25519MLKEM768]** и сохраните подписку.
3. Повторите тест узла VLESS REALITY в этой подписке.

В Karing 1.2.28.3100 для Windows параметр относится ко всей выбранной подписке
и по умолчанию выключен. Проверено с Xray-core 26.11.9. Адрес подписки, UUID и
серверные настройки для этого исправления менять не требуется. [Примечания к версии Karing](https://github.com/KaringX/karing/releases/tag/v1.2.27.3003)

Если тест снова завершится ошибкой, обновите подписку и сравните адрес, порт,
SNI, отпечаток uTLS, публичный ключ REALITY и short ID с профилем из панели.

## English

| Symptom | Checks |
| --- | --- |
| Panel is unreachable | For SSH-only mode, open the SSH tunnel and check `pm2 status`. For public access, use the exact URL from the installer report and check DNS, TLS, and `systemctl status caddy-naive`. |
| Lost administrator password | Read `/root/vertaflux-install-report.txt` for the initial credentials. Run `sudo bash /opt/panel-naive-mieru/scripts/recover_access.sh` to replace the panel or HTTP Basic Auth password. |
| A profile cannot connect | Use **Diagnostics → Client connection check** and check protocol access, expiry, and quota. Refresh the subscription after port changes. For Mieru, check both the port and TCP/UDP transport. |
| Karing reports `reality verification failed` | [Enable Reality-X25519MLKEM768 for the subscription](#karing-and-vless-reality). |
| Xray or Hysteria2 is failed | Read `journalctl -u xray -n 50` or `journalctl -u hysteria-server -n 50`. For TLS errors, check certificate validity, the configured key path, and access for the service user. |
| Hysteria2 logs `0x0` or `:0` | Correlate the entry with a client request. A `0x0` close after a successful transfer is usually normal. Repeated `:0` entries during failed requests warrant checking the client profile and version. |
| Component update fails | Check **Updates** and use `journalctl -u vertaflux-panel-update.service -n 80` over SSH. If recovery fails, the journal reports the backup location. |
| Cascade drops connections | Check **Settings → Cascade → Check status** and `journalctl -u redsocks -u mieru -n 80`. Compare the configured `conn_max` and running `LimitNOFILE`. |

Run `sudo bash update.sh --doctor` for an installation check. See the [supply chain notes](supply-chain.md)
for pinned binaries and test coverage.

### Karing and VLESS REALITY

If Karing reports `reality verification failed` with Xray-core 26.9.8 or later,
enable hybrid key exchange support for the subscription.

1. Open **My profiles** in Karing and edit the VertaFlux subscription.
2. Enable **Support [Reality-X25519MLKEM768]** and save the subscription.
3. Test the VLESS REALITY node in that subscription again.

Karing 1.2.28.3100 for Windows leaves this per-subscription setting off by default.
Verified with Xray-core 26.11.9. This fix uses the same subscription URL, UUID, and
server configuration. [Karing release notes](https://github.com/KaringX/karing/releases/tag/v1.2.27.3003)

If the test still fails, refresh the subscription and compare the endpoint, port,
SNI, uTLS fingerprint, REALITY public key, and short ID with the profile from the panel.
