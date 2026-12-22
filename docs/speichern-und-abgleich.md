# Speichern und Abgleich

Festlegung für den Server, den Markdown-Ordner und die Website. Gilt, bis hier etwas anderes steht.

## Grundsätze

1. Im Betrieb gilt die Datenbank. Der Ordner mit den `.md`-Dateien ist ein Abbild, das jederzeit ohne Vault lesbar bleibt. Änderungen von außen im Ordner werden übernommen.
2. Jede Notiz ist ein Yjs-Dokument mit einem Text `md`, der die ganze Datei enthält, auch den Kopfbereich (YAML). Es wird nie umformatiert.
3. Bestätigt wird erst, was dauerhaft in der Datenbank steht. An andere Geräte geht es ebenfalls erst danach.
4. Yjs-Änderungen dürfen doppelt und in beliebiger Reihenfolge ankommen. Deshalb darf jeder im Zweifel noch einmal senden; es gibt keine Buchführung über Wiederholungen.
5. Eine Bearbeitung gewinnt gegen eine Löschung.

## Ordneraufteilung

```
crates/vault-md/       Notizen lesen: Datei <-> Text, Pfade, Überschriften, Links, Embeds. Ohne Ein-/Ausgabe.
crates/vault-server/   crdt.rs    Yjs-Dokumente (yrs) laden, ändern, zusammenführen
                       store.rs   Datenbank und alle Regeln; läuft in genau einem Thread
                       http.rs    Website ausliefern, WebSocket, Verlauf
                       folder.rs  Markdown-Ordner; kennt die Datenbank nur über den Trait FolderStore
web/                   Website
```

Daten zur Laufzeit: `<notes>/` (die `.md`-Dateien) und `<state>/vault.db`. Die Datenbank liegt immer auf einer lokalen Platte, in Docker in einem Volume, nie in einem Windows-Ordner, der in den Container gereicht wird.

## Datei und Text

- Notizen sind Dateien mit Endung `.md`. Alles andere (Bilder, `.base`, Punktordner, Verknüpfungen) lässt der Server unberührt.
- Der Text im Yjs-Dokument hat nur `\n`. BOM und einheitliches `\r\n` merkt sich die Datenbank und setzt sie beim Schreiben wieder ein. (Der Editor zählt `\r\n` als ein Zeichen; mit `\r` im Text lägen die Positionen daneben.)
- Kein gültiges UTF-8, gemischte Zeilenenden oder einzelne `\r`: keine Notiz. Die Datei bleibt unberührt und wird als Problem gemeldet.
- Zwei Pfade sind gleich, wenn sie nach NFC und Kleinschreibung gleich sind (`path_key`). Neue Namen aus der Website prüft `check_path`.

## Datenbank

SQLite, `journal_mode=WAL`, `synchronous=FULL`.

- `meta(key, value)`: `schema`, `vault` (UUID, neu bei neuer Datenbank), `seq`.
- `docs`: `id` (UUIDv7, 16 Byte), `path`, `path_key` (eindeutig unter nicht gelöschten), `bom`, `crlf`, `state` (ganzer Yjs-Zustand), `seq`, `created_at`, `edited_at`, `deleted_at`,
  `disk_path`, `disk_hash`, `disk_state`, `disk_seq` (was zuletzt sicher im Ordner stand),
  `write_path`, `write_hash`, `write_state`, `write_seq` (ein begonnener Schreibvorgang).
- `revisions(id, doc_id, created_at, kind, path, text)`: Verlauf als Klartext.

`seq` ist ein Zähler für die ganze Datenbank. Jede wirksame Änderung an einer Notiz (Text, Pfad, Löschen, Wiederherstellen) erhöht ihn, und die Notiz bekommt den neuen Wert.

Alle Befehle laufen nacheinander im Datenbank-Thread. Was gleichzeitig wartet, kommt in eine gemeinsame Transaktion. Erst nach dem Commit gehen Bestätigungen und Meldungen hinaus, in Commit-Reihenfolge. Scheitert der Commit, wird der Zwischenspeicher verworfen, nichts bestätigt und jede Verbindung geschlossen; die Geräte senden dann erneut.

Jede eigene Textänderung des Servers (Einlesen, Links anpassen, Fassung wiederherstellen) nutzt eine frische zufällige Yjs-Client-ID.

**Verlauf.** Eine Fassung entsteht nur, wenn der Text sich von der letzten unterscheidet: beim ersten Einlesen, nach 5 Minuten Ruhe, spätestens alle 30 Minuten während des Schreibens und immer vor einer Änderung von außen, vor dem Anpassen von Links, vor dem Löschen und vor dem Wiederherstellen einer Fassung.

## Abgleich

Ein WebSocket pro Fenster: `/api/v1/sync`, Unterprotokoll `vault-sync.v1`. Steuerung als JSON-Text, Notizinhalte binär. Jede Verbindung bekommt alle Notizen; Rechte könnten später genau an dieser Stelle filtern.

Binär: `Art (1 Byte) | Notiz-ID (16) | Zahl (8, big endian) | Nutzlast`

| Art | Richtung | Bedeutung | Zahl | Nutzlast |
|---|---|---|---|---|
| 1 PULL | Gerät → Server | gib mir, was mir fehlt | 0 | Yjs-Zustandsvektor (leer erlaubt) |
| 2 PUSH | Gerät → Server | meine Änderung | frei gewählte Nummer | Yjs-Update |
| 17 DIFF | Server → Gerät | Antwort auf PULL | `seq` der Notiz | Yjs-Update |
| 18 ACK | Server → Gerät | dauerhaft gespeichert | Nummer aus PUSH | `seq` der Notiz (8 Byte) |
| 19 UPDATE | Server → Gerät | Änderung von woanders | `seq` der Notiz | Yjs-Update |
| 20 RESYNC | Server → Gerät | nicht gespeichert, mir fehlen Vorgänger | Nummer aus PUSH | Zustandsvektor des Servers |

JSON vom Gerät:

- `{"t":"hello","proto":1}` als erste Nachricht
- `{"t":"create","id","path"}`: anlegen. Bekannte ID: keine Wirkung. Pfad belegt: der Server hängt ` 2`, ` 3` … an.
- `{"t":"rename","id","path"}`: nur mit Verbindung. Passt Links in anderen Notizen an.
- `{"t":"delete","id"}`, `{"t":"restore","id"}`: nur mit Verbindung.
- `{"t":"revert","id","rev"}`: Text einer Fassung wiederherstellen, als neue Änderung.
- `{"t":"ping"}`

JSON vom Server:

- `{"t":"welcome","vault","seq","docs":[{"id","path","seq"}],"problems":[…]}`: immer die vollständige Liste der nicht gelöschten Notizen.
- `{"t":"doc","id","path","seq"}`: angelegt, umbenannt oder wiederhergestellt; geht an alle, auch an den Absender.
- `{"t":"gone","id"}`: gelöscht.
- `{"t":"refused","id","op","reason"}`: `path_taken`, `path_invalid`, `unknown`, `too_large`.
- `{"t":"problems","list":[…]}`: Hinweise zum Ordner, ersetzt die vorige Liste.
- `{"t":"pong"}`

Regeln des Servers:

- Welcome-Liste und Anmeldung für UPDATEs geschehen in einem Schritt; dazwischen geht nichts verloren.
- PUSH ohne Wirkung (schon bekannt): ACK mit der aktuellen `seq`, kein UPDATE.
- PUSH mit fehlenden Vorgängern: nichts speichern, RESYNC. Das Gerät sendet dann alles, was dem Zustandsvektor fehlt.
- PUSH auf eine gelöschte Notiz: Ändert er den Text, lebt die Notiz wieder auf (Pfad belegt: Zusatz ` 2`), `doc` an alle. Sonst ACK und `gone`.
- PUSH auf eine unbekannte ID: `refused` mit `unknown`. Das Gerät sendet `create` und danach den ganzen Zustand.
- Läuft die Warteschlange einer Verbindung voll, wird sie geschlossen.

HTTP: `GET /api/v1/docs/{id}/revisions` (Liste), `GET /api/v1/revisions/{rev}` (Text), `GET /api/v1/trash`, `GET /api/v1/health`, sonst die Website.

## Gerät

IndexedDB `vault-<vault>`: `docs {id, path, seq, isNew}` und `updates {doc, data, pending}` (nur anhängen). Außerdem `vault-meta`: zuletzt benutzter Vault und höchste gesehene `seq`.

- Jede eigene Änderung wird sofort mit `pending: 1` gespeichert (`durability: "strict"`), dann gesendet. ACK setzt `pending: 0`. Die Anzeige „nicht auf dem Server“ zählt genau diese Einträge.
- Nach `welcome`: neue Notizen anlegen, dann Ausstehendes senden, dann jede Notiz mit anderer `seq` holen. So sind alle Notizen auch ohne Netz da.
- `seq` einer Notiz wird nur übernommen, wenn die Notiz in dieser Verbindung schon vollständig war (gleiche `seq` im `welcome` oder DIFF erhalten).
- Notiz fehlt im `welcome` und nichts steht aus: lokal entfernen. Steht etwas aus: senden.
- Mehrere Fenster teilen sich die IndexedDB. Zusammenfassen alter Einträge geschieht in einer Transaktion.
- Ist die `seq` im `welcome` kleiner als die höchste gesehene, wurde die Datenbank zurückgesetzt: Das Gerät hört auf abzugleichen und sagt das. Es verwirft nichts.
- Funktioniert auch ohne Service Worker und Web Locks, weil es die im WLAN ohne HTTPS nicht gibt. Dann lässt sich die Seite offline nur nicht neu laden.

## Markdown-Ordner

Eine Schleife, alle 2 Sekunden: erst lesen, dann schreiben. Kein Dateiwächter, weil Änderungen aus Windows im Docker-Container keinen auslösen würden.

**Lesen.** Größe und Änderungszeit jeder `.md`-Datei mit dem letzten Durchlauf vergleichen; beim Start und einmal pro Stunde den Inhalt aller Dateien. Eine Datei wird erst übernommen, wenn sie zwei Durchläufe lang gleich blieb.

- Neu: Notiz anlegen. Gleicher Inhalt wie eine verschwundene Notiz, auf beiden Seiten eindeutig: umbenannt, die ID bleibt.
- Geändert: Der Server nimmt den Stand, der zuletzt im Ordner lag (`disk_state`), ändert ihn wie ein weiteres Gerät zum Dateiinhalt und führt das mit dem aktuellen Stand zusammen.
- Verschwunden, zwei Durchläufe lang: Notiz löschen. Mehr als 10 auf einmal: nichts löschen, Dateien zurückschreiben, Hinweis zeigen.

**Schreiben.** Jede Notiz, deren `seq` größer als `disk_seq` ist:

1. `begin_write`: Inhalt, Hash und Stand als begonnenen Schreibvorgang in der Datenbank festhalten.
2. In eine temporäre Datei schreiben, auf die Platte zwingen.
3. Prüfen, dass die Zieldatei noch den bekannten Hash hat (oder fehlt, wenn sie neu ist). Sonst abbrechen, der nächste Durchlauf liest sie ein.
4. Umbenennen auf den Zielnamen. Bei geändertem Pfad danach die alte Datei löschen, falls ihr Hash der bekannte ist.
5. `end_write`: Der begonnene Vorgang wird der bekannte Stand.

Bricht der Server zwischen 1 und 5 ab, erkennt er seine eigene Datei am Hash aus Schritt 1 und liest sie nicht als fremde Änderung ein. Sonst stünde Text doppelt da.

**Schutz.** `<notes>/.vault/id` enthält die Kennung des Vaults. Fehlt sie oder ist sie fremd, obwohl die Datenbank schon Notizen hat (Laufwerk nicht verbunden, falscher Ordner), ruht der Ordner-Abgleich mit Hinweis.

## Sicherheit ohne Anmeldung

- Der Server lauscht auf `127.0.0.1`. Andere Adressen lehnt er ab, außer mit `--demo` (eigene Beispielnotizen, kein frei wählbarer Ordner) oder im Container, dessen Port nur auf `127.0.0.1` veröffentlicht wird.
- `Host` muss `localhost` oder eine IP-Adresse sein, und beim WebSocket muss `Origin` dazu passen. Sonst könnte jede fremde Website im selben Browser mitlesen.
- Strenge Content-Security-Policy. Notizinhalte und Notiztitel stehen nie im Protokoll des Servers.

## Bewusst nicht dabei

Anhänge, `.base`, Suche im Text, Umbenennen und Löschen ohne Netz, Hinweise auf gleichzeitig geänderte Stellen, Ausdünnen des Verlaufs, Zurückspielen einer alten Datenbank.
