# Anmeldung

Festlegung für Konto, Geräte und Anmeldung. Gilt, bis hier etwas anderes steht. Speichern und Abgleich: [speichern-und-abgleich.md](speichern-und-abgleich.md).

## Grundsätze

1. Normaler Weg: Passwort und ein Code aus der 2FA-App. Ein Passkey (zum Beispiel in Bitwarden) kommt nach der Einrichtung dazu und ersetzt dann beim Anmelden beides.
2. Vault fragt nicht nach einer E-Mail-Adresse und verschickt keine E-Mails. 2FA-App und Passwortmanager zeigen als Namen „Vault“. Erst mit weiteren Nutzern braucht jeder eine Kennung; das Feld `users.email` bleibt bis dahin leer.
3. Anmelden schützt die Verbindung zum Server. Auf jedem angemeldeten Gerät liegt eine lesbare Kopie aller Notizen; die schützt nur die Sperre des Geräts.
4. Wer abgemeldet wird, verliert nichts: Lesen und Schreiben gehen weiter, gesendet wird nach dem nächsten Anmelden. Gelöscht wird eine Kopie nur auf ausdrücklichen Auftrag („Sperren und löschen“) oder beim Abmelden an diesem Gerät selbst. „Unbekannt“ oder „abgelaufen“ heißt nie löschen.
5. Bisher gibt es genau einen Nutzer. Ihm gehören alle Vaults dieses Servers; das Konto liegt deshalb neben ihnen in `accounts.db`.

## Wann eine Anmeldung nötig ist

| Start | Wer hineinkommt |
|---|---|
| `--notes` ohne `--origin` | nur dieser Computer, ohne Anmeldung |
| `--demo` ohne `--origin` | jeder im WLAN, ohne Anmeldung, nur Beispielnotizen |
| mit `--origin <Adresse>` | nur wer angemeldet ist, auch an diesem Computer selbst |

- `--origin` ist die eine Adresse der Website: `https://name`, zum Ausprobieren auch `http://localhost:<port>`. IP-Adressen gehen nicht, denn Passkeys brauchen einen Namen. `Host`, `Origin` und Passkeys werden nur damit verglichen, nie mit Angaben aus der Anfrage. Der Server selbst spricht kein HTTPS; das macht ein Programm davor.
- Mit `--origin` lauscht der Server auf `127.0.0.1`, mit `--container` auf allen Adressen des Containers.
- Ohne `--origin` lehnt er jede Anfrage ab, die ein anderes Programm weitergereicht hat (`X-Forwarded-For`, `CF-Connecting-IP`, `Tailscale-User-Login` und ähnliche). So öffnet ein versehentlich eingerichteter Tunnel nichts.
- Beispielnotizen, die schon ein Konto haben, öffnet der Server nur mit `--origin`.

Ohne Anmeldung erreichbar sind nur die Dateien der Website (ohne Notizen), `/api/v1/health` und die Wege zum Anmelden. Alles andere antwortet mit 401. Neue Wege gehören in `notes` (`http.rs`) oder `closed` (`auth.rs`), dann sind sie geschützt.

## Einrichten und zurücksetzen

Solange sich niemand anmelden kann, schreibt der Server beim Start `Einrichtungscode: …` in die Ausgabe, bei jedem Start einen neuen. Die Website nimmt ihn auch aus der Adresse (`/#setup=<Code>`) und entfernt ihn dort sofort. Schritte: Passwort, 2FA-App mit einem ersten Code, zehn Wiederherstellungscodes, auf Wunsch ein Passkey. Es gewinnt genau eine Einrichtung.

**Passwort oder 2FA verloren:** mit einem Wiederherstellungscode statt des 2FA-Codes, mit einem Passkey, oder über den Server: eine leere Datei `anmeldung-zuruecksetzen` (auch `.txt`) neben `accounts.db` anlegen und neu starten. Danach gibt es wieder einen Einrichtungscode. Passwort, 2FA, Wiederherstellungscodes und Passkeys sind weg, alle Geräte abgemeldet. Notizen, Geräteliste und Nutzer bleiben, also passt auch, was Geräte noch nicht gesendet haben. Wer in diesen Ordner schreiben kann, kann die Notizen ohnehin lesen.

## Regeln beim Anmelden

- Passwort: 12 bis 200 Zeichen, nach NFC, gespeichert mit Argon2id. Keine weiteren Vorschriften.
- 2FA: TOTP mit SHA-1, 6 Ziffern, 30 Sekunden; der vorige und der nächste Code gelten auch. Jeder Code gilt einmal, danach kein älterer mehr.
- Wiederherstellungscode: 16 Zeichen, gilt einmal, ersetzt nur den 2FA-Code, nicht das Passwort. Gespeichert ist nur die Prüfsumme.
- Falsches Passwort und falscher Code: immer dieselbe Antwort.
- Passkey: Das Gerät muss Finger, Gesicht oder PIN geprüft haben. Ein Passkey gilt nur für den Namen, unter dem er angelegt wurde.
- **Bremse:** Ab dem 5. falschen Passwort in Folge wartet jeder Versuch 1, 2, 4 … höchstens 60 Sekunden. Ab dem 5. falschen Code zum richtigen Passwort 30 Sekunden, verdoppelt bis zu einer Stunde. Das gilt für alle zusammen und bis zum nächsten Anmelden oder Neustart; ein neues Passwort beendet das Warten nach falschen Codes. Geprüft wird immer nur ein Passwort zugleich, und ein Versuch zählt auch, wenn die Gegenseite vorher auflegt. Wer dauernd falsche Passwörter schickt, kann das Anmelden mit Passwort also stören. Der Passkey hat keine Bremse, denn eine Unterschrift lässt sich nicht raten; angemeldete Geräte merken davon nichts.
- Meldet sich ein neues Gerät an, sehen das alle verbundenen Geräte.

## Geräte

Ein Gerät ist ein Browser. Es bekommt ein Cookie `vault-<Ende der Server-Kennung>` (mit HTTPS `__Host-…` und `Secure`; immer `HttpOnly`, `SameSite=Strict`). Die Kennung steht in `accounts.db`; kam das Konto aus einer älteren Datenbank, ist sie die des ersten Vaults, damit alle angemeldet bleiben. Die Datenbank kennt nur die Prüfsumme. Wer 90 Tage nicht da war, meldet sich neu an. Meldet sich ein abgemeldetes Gerät wieder an, bleibt es dasselbe Gerät.

| Zustand | Bedeutung |
|---|---|
| `active` | angemeldet |
| `ended` | von anderswo abgemeldet, seine Kopie liegt noch dort |
| `leaving` | hat sich selbst abgemeldet und muss seine Kopie löschen; meist nur für einen Augenblick |
| `out` | hat das getan; steht nicht mehr in der Liste |
| `wipe` | muss seine Kopie löschen, sobald es wieder fragt |
| `wiped` | hat das getan |

Jede Änderung wirkt sofort: Offene Verbindungen des Geräts werden in allen Vaults geschlossen, und was von ihm noch wartet, wird nicht mehr ausgeführt. Dafür prüft der Server Gerät und frische Anmeldung noch einmal zusammen mit der Änderung selbst (`ask_as`): Eine Anfrage kann beliebig lange unterwegs sein.

**Sperren und löschen** erreicht ein Gerät erst, wenn dort jemand Vault öffnet und es Verbindung hat. Bis dahin schützt nur seine Bildschirmsperre, und das sagt die Website. Das Gerät erkennt sich auch ohne Cookie an seiner Nummer. Diese Nummer ist kein Geheimnis und öffnet nichts.

**Noch einmal anmelden.** Was bestimmt, wer hineinkommt (Passwort, 2FA, Codes, Passkeys, Sperren), geht nur in den 10 Minuten nach einer Anmeldung an diesem Gerät. Danach fragt die Website noch einmal. Ein neues Passwort meldet alle anderen Geräte ab.

## Auf dem Gerät

- Fenster (`dialog`) sperren nur die Seite von Vault, nicht den ganzen Browser-Tab (`lift` in `ui.ts` statt `showModal`). Sonst ließen sich die Kästchen nicht anklicken, die ein Passwortmanager in die Seite setzt.
- Vor jedem Verbinden fragt die Website `GET /api/v1/session`, weil der Browser nicht verrät, warum ein WebSocket abgelehnt wurde. Keine Antwort heißt ohne Verbindung. Abgemeldet fragt sie alle 30 Sekunden und beim Zurückkehren, weil sich ein anderes Fenster angemeldet haben kann.
- Gibt es schon Notizen, steht oben „Abgemeldet“ und „Anmelden“, und man kann weiterschreiben. Sonst erscheint gleich das Formular.
- Die IndexedDB heißt `vault-<vault>-<Nutzer>`. Was ein Nutzer noch nicht gesendet hat, geht nie im Namen eines anderen hinaus. Was vor dem Einschalten der Anmeldung geschrieben und nicht gesendet wurde, gehört niemandem; die Website bietet es als „früherer Vault“ an. `vault-meta` enthält zusätzlich die Nummer des Geräts.
- Abmelden löscht alle Notizen und Einstellungen dieses Browsers und warnt vorher, wenn etwas noch nicht gesendet ist, auch in einem anderen oder früheren Vault. Andere Fenster laden dabei neu. Geht die Antwort des Servers verloren, löscht der Browser beim nächsten Verbinden, denn `session` antwortet ihm bis dahin mit `wipe`.
- Lässt sich die Kopie nicht löschen, zeigt die Seite keine Notizen mehr, sagt das und versucht es beim nächsten Öffnen wieder. Der Server erfährt erst davon, wenn sie wirklich weg ist.
- Solange die Wiederherstellungscodes zu sehen sind, verbindet sich die Seite nicht: Gehört der Browser noch zu einem früheren Vault, würde sie sonst neu laden, und die Codes wären weg.

## Schnittstelle

Alles unter `/api/v1/`, JSON. POST nur mit passendem `Origin`. Fehler: `{"error":"…"}`.

| Weg | Inhalt |
|---|---|
| `GET session?device=` | ohne Anmeldung `{"login":false,"vaults"}`, sonst `{"login":true,"state":"setup|out|in|wipe","device"}`, nur bei `in` auch mit `vaults` |
| `POST wiped` | `{device}`: Kopie ist gelöscht (nach `wipe` oder `leaving`) |
| `POST setup/begin` | `{setup}` → `{secret,uri,qr}` |
| `POST setup` | `{setup,password,secret,code,name}` → `{device,recovery}` |
| `POST login` | `{password,code,name}` → `{device}` |
| `POST login/passkey/begin`, `login/passkey` | → `{id,options}`; `{id,credential,name}` → `{device}` |
| `GET account` | `{recovery,devices,passkeys}` |
| `POST account/devices/end`, `logout` | `{id}`; ohne Inhalt |
| `POST account/password`, `account/totp/begin`, `account/totp`, `account/recovery`, `account/passkeys/begin`, `account/passkeys`, `account/passkeys/remove`, `account/devices/wipe` | nur kurz nach dem Anmelden, sonst 403 `confirm` |

Fehler: `wrong`, `code_used`, `wait` (429, mit `seconds`), `signed_out` (401), `confirm`, `setup_code`, `password`, `code`, `passkey`, `unknown`.

## Wer was geschrieben hat

Der Server gibt es heraus (`authors` und `by`, siehe „Verlauf“ in [speichern-und-abgleich.md](speichern-und-abgleich.md)), und zwar mit dem Namen des Geräts statt seiner Nummer; bei einem abgemeldeten Gerät, das er noch kennt, ebenso, sonst mit `null`. Die Website zeigt es im Verlauf einer Notiz. Tabelle `authorship`: welche Zeichen (`client`, `start` bis `until`, wie Yjs sie zählt) von wem stammen (`source`: `device`, `folder` oder `server`, dazu Nutzer und Gerät), wann sie geschrieben wurden und ob dabei eine Verbindung bestand. `begun_at` ist die Zeit des Servers, zu der das Erste davon ankam, `received_at` die des Letzten; nur sie entscheiden, zu welcher Fassung ein Eintrag gehört. Das Gerät sendet dafür Art 3 WRITTEN. Zeit und „ohne Verbindung“ sind Angaben des Geräts, eine Zeit in der Zukunft wird gekürzt. Ohne Verbindung beginnt nach 5 Minuten Pause ein neuer Eintrag mit eigener Zeit. Festgehalten wird nur, was für den Server neu ist: Wer Bekanntes noch einmal schickt, wird nicht zum Verfasser. Löschungen haben keinen Verfasser. Bei älteren Texten bleibt es offen. Wird eine Notiz endgültig gelöscht, verschwinden auch ihre Einträge. Bringt ein Gerät sie danach zurück, steht zu dem Text, den es dabei mitbringt, kein Verfasser.

## Bewusst nicht dabei

Weitere Nutzer und Einladungen, fremde Computer ohne bleibende Kopie, Passwort abschalten, Schutz vor einer zurückgespielten älteren Datenbank (sie würde entfernte Geräte und Passkeys wieder zulassen; gehört zum Backup), HTTPS im Server selbst.
