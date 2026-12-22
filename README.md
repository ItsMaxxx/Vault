# Vault

Eine eigene Notiz-Website: Markdown-Notizen im Browser bearbeiten, auch eingebettete Notizen direkt in der Seite.
Später kommt ein Server dazu, der die Notizen speichert und zwischen Geräten abgleicht.

**Stand:** erster Versuch mit erfundenen Beispielnotizen in `web/demo`. Es wird nichts gespeichert, Neuladen setzt alles zurück.

## Starten

`Start.cmd` doppelklicken (braucht [Node.js](https://nodejs.org)). Der Browser öffnet die Seite.
Fürs Handy im selben WLAN die Adresse eintippen, die im Fenster hinter „Handy im WLAN“ steht.

## Tests

In `web`: einmal `npx playwright install chromium`, danach `npm test`.
Läuft `Start.cmd` gerade, vorher `VAULT_URL=http://localhost:5173` setzen.
