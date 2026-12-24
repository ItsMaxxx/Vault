# Vault

Eine eigene Notiz-Website: Markdown-Notizen im Browser lesen und bearbeiten, auch eingebettete Notizen direkt in der Seite.
Ein kleiner Server speichert sie und gleicht sie zwischen Geräten ab. Alle Notizen liegen zusätzlich als normale Dateien (`.md`, Bases als `.base`) in einem Ordner; was dort geändert wird, übernimmt Vault.

**Stand:** Speichern, Abgleich, Verlauf, Papierkorb und Arbeiten ohne Netz funktionieren. Links lassen sich anklicken und ziehen beim Umbenennen mit, Tabellen, Checkboxen und Formeln werden dargestellt. Bilder stehen in der Notiz, PDFs öffnen sich an der verlinkten Seite; neue Anhänge lassen sich einfügen, hineinziehen, auswählen oder fotografieren, auch ohne Netz. Die Suche findet Wörter in allen Notizen und Tags, ein Schnellöffner führt mit ein paar Buchstaben zu jeder Notiz. Beim Schreiben helfen Vorschläge für Links und Tags, ein `/`-Menü, Vorlagen und eine Leiste zum Formatieren. Der Verlauf zeigt, was sich zwischen zwei Fassungen einer Notiz geändert hat und wer es geschrieben hat. Der ganze Vault lässt sich unter einem Namen festhalten und später darauf zurücksetzen. Eigenschaften stehen als Felder über der Notiz, und Bases zeigen Notizen als Tabelle oder Karten. Ein Server kann mehrere Vaults haben, zwischen denen man wechselt. Eine Anmeldung mit Passwort, 2FA-Code und Passkeys ist gebaut und lässt sich mit Beispielnotizen ausprobieren. An eigene Notizen kommt bisher nur der PC selbst.

## Starten

Einmal installieren: [Node.js](https://nodejs.org) und [Rust](https://rustup.rs). Dann:

- **Ausprobieren:** `Start.cmd` doppelklicken. Der Browser öffnet erfundene Beispielnotizen. Fürs Handy im selben WLAN die Adresse eintippen, die im Fenster hinter „Handy im WLAN“ steht. Fragt Windows, ob Vault ins Netzwerk darf: zulassen.
- **Eigene Notizen:** den Ordner auf `Start.cmd` ziehen. Vault kopiert ihn nach `daten\kopien` und arbeitet nur mit der Kopie, das Original bleibt unberührt. Zum Weiterarbeiten denselben Ordner noch einmal daraufziehen. Eine vorhandene Kopie wird nie überschrieben.
- **Anmeldung ausprobieren:** `Anmeldung testen.cmd` doppelklicken. Der Browser führt durch die Einrichtung. Das geht nur an diesem PC, nicht am Handy.

Beim ersten Mal baut Vault sich selbst, das dauert etwas. Das Fenster offen lassen; schließen beendet Vault.

Ohne HTTPS lässt sich die Seite am Handy nur öffnen, wenn der PC erreichbar ist. Eine schon offene Seite arbeitet auch ohne Verbindung weiter.

## Mehrere Vaults

Über der Notizliste steht der Name des geöffneten Vaults. Ein Klick darauf zeigt alle, wechselt zwischen ihnen und legt neue an. Jeder hat seinen eigenen Ordner mit Notizen, Suche und Links bleiben darin.

Einen vorhandenen Ordner als weiteren Vault benutzen: eine Kopie davon in den Ordner für weitere Vaults legen und dann in Vault einen neuen mit genau diesem Namen anlegen. Bei den Beispielnotizen ist das `daten\demo\vaults`, bei eigenen Notizen der Ordner `stand\vaults` neben der Kopie, mit Docker `daten\vaults`.

## Docker

In eine Datei `.env` neben `compose.yaml` schreiben, wo die Notizen liegen: `VAULT_NOTES=C:/Pfad/zu/den/Notizen`. Vault ändert die Dateien in diesem Ordner, also zuerst mit einer Kopie testen.
Weitere Vaults liegen in `daten/vaults`, oder wo `VAULT_VAULTS` hinzeigt.
Danach `docker compose up -d --build` und <http://127.0.0.1:8421> öffnen.

## Tests

- Server: `cargo test`
- Website und alles zusammen: in `web` einmal `npm ci` und `npx playwright install chromium`, danach `npm test`.
- Mit einem echten Notizordner: `VAULT_TESTDATA` auf den Ordner setzen. Die Tests lesen ihn nur und geben nur Zahlen aus.
- Gegen das Docker-Image: `docker build -t vault .`, dann in `web` mit `VAULT_IMAGE=vault` `npx playwright test together real-vault`.

Wie Speichern und Abgleich funktionieren, steht in [docs/speichern-und-abgleich.md](docs/speichern-und-abgleich.md), wie die Anmeldung funktioniert, in [docs/anmeldung.md](docs/anmeldung.md).
