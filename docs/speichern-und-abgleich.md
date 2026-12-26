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
crates/vault-md/       Notizen lesen: Datei <-> Text, Pfade, Links und Embeds, Suche. Ohne Ein-/Ausgabe.
crates/vault-facts/    führt server/facts.js der Website aus und sagt, welche Links, Tags und Eigenschaften eine Notiz hat
crates/vault-server/   crdt.rs    Yjs-Dokumente (yrs) laden, ändern, zusammenführen
                       store.rs   Datenbank eines Vaults und alle Regeln; läuft in genau einem Thread
                       store/schema.rs      Aufbau der Datenbank, Übernahme einer älteren
                       store/history.rs     Fassungen: speichern, prüfen, lesen
                       store/steps.rs       Umbenennen samt Links und wie man es zurücknimmt
                       store/links.rs       welche Notizen ein Umbenennen angehen kann
                       store/since.rs       was sich seit einem Moment geändert hat
                       store/marks.rs       Stände des ganzen Vaults
                       store/trash.rs       Papierkorb und endgültiges Löschen
                       store/authorship.rs  wer was geschrieben hat
                       index.rs   Verzeichnis eines Vaults: Links, Tags und Eigenschaften aller Notizen, und die Suche
                       vaults.rs  alle Vaults dieses Servers: öffnen, anlegen, umbenennen, finden
                       accounts.rs  Konten, Geräte und die Liste der Vaults, in einer eigenen Datenbank
                       http.rs    Website ausliefern, WebSocket, Verlauf, wer überhaupt hineindarf
                       auth.rs    Anmeldung, siehe anmeldung.md
                       folder.rs  Markdown-Ordner; kennt die Datenbank nur über den Trait FolderStore
                       attachments.rs  Anhänge herausgeben und neue ablegen
web/                   Website; darin src/
                       sync.ts       Abgleich und Speicherung im Browser
                       lean.ts       welche Notizen auf diesem Gerät liegen und welche wieder gehen,
                                     packed.ts die Liste und die Angaben aller Notizen in wenigen großen Stücken
                       vaults.ts     Vault wechseln, anlegen, umbenennen; place.ts liest die Adresse,
                                     own.ts Einstellungen je Vault, others.ts sendet, was in anderen Vaults wartet
                       links.ts      findet Links, nach denselben Regeln wie vault-md
                       markdown.ts   Grammatik: Markdown mit den Zusätzen von Obsidian
                       preview.ts    zeigt Links, Tabellen, Checkboxen und Formeln statt ihres Textes
                       index.ts      Text, Links und Tags aller Notizen, für alles, was darin sucht
                       facts.ts      was in einer Notiz steht: Links, Tags, weitere Namen, Eigenschaften;
                                     server-facts.ts dasselbe für den Server
                       tags.ts       was ein Tag ist, auch im Kopfbereich
                       fold.ts       Vergleich ohne Groß/Klein und Akzente
                       match.ts      welche Notiz zu einer Suche passt, nach denselben Regeln wie vault-md
                       search.ts     Suche in Texten und Namen, far.ts fragt dafür den Server, finder.ts die Liste neben der Notiz,
                                     rows.ts zeichnet von langen Listen nur, was in der Nähe des Bildschirms ist,
                                     quick.ts der Schnellöffner, reveal.ts zeigt eine Fundstelle
                       history.ts    Verlauf einer Notiz, compare.ts das Fenster zum Vergleichen, diff.ts findet die Unterschiede,
                                     writers.ts sagt, wer welche Stelle geschrieben hat
                       marks.ts      Stände des ganzen Vaults, trash.ts Papierkorb, server.ts fragt den Server und meldet Fehler
                       paths.ts      was der Pfad einer Notiz sagt
                       notes.ts      alle Namen: welche Notiz ein Link meint, der kürzeste Link, die Reihenfolge der Liste
                       names.ts      welche Notiz jemand meint, der ein paar Buchstaben tippt
                       suggest.ts    Vorschläge nach `[[`, `#` und `/`
                       format.ts     Formatieren, Listen, Tab; bar.ts die Leiste dazu und die Wörterzahl
                       templates.ts  Vorlagen einfügen, fill.ts füllt sie aus
                       extract.ts    macht aus einer Auswahl eine eigene Notiz
                       files.ts      Anhänge: Liste, Inhalte auf dem Gerät, Hochladen
                       attach.ts     Einfügen: Zwischenablage, Ziehen, Auswählen, Kamera
                       pictures.ts   Bilder in der Notiz
                       viewer.ts     große Ansicht, pdf.ts darin für PDFs
                       properties.ts Eigenschaften im Kopfbereich lesen und ändern, panel.ts zeigt sie als Felder
                       base.ts       Beschreibung einer Base lesen und auswerten, expression.ts ihre Formeln und Filter,
                                     library.ts die Notizen und Anhänge, wie eine Base sie sieht, base-view.ts die Anzeige
```

Daten zur Laufzeit:

```
<notes>/                 Notizen des ersten Vaults
<vaults>/<Name>/         Notizen jedes weiteren Vaults, ohne `--vaults` in <state>/vaults/<Name>/
<state>/vault.db         Datenbank des ersten Vaults
<state>/vaults-db/<id>.db  Datenbank jedes weiteren Vaults
<state>/accounts.db      Konto, Geräte und die Liste der Vaults
<Datenbank>-index.db     Verzeichnis eines Vaults, neben seiner Datenbank
```

Ins Backup gehört alles davon, nur die Verzeichnisse nicht: Sie entstehen von selbst neu. Ohne `accounts.db` kennt der Server nur noch den ersten Vault, und die Anmeldung ist weg. Die Datenbanken liegen immer auf einer lokalen Platte, in Docker in einem Volume, nie in einem Windows-Ordner, der in den Container gereicht wird.

## Mehrere Vaults

Ein Server kann mehrere Vaults haben, zum Beispiel einen für private Notizen und einen für eine Wissensdatenbank. Jeder hat einen eigenen Ordner, eine eigene Datenbank, ein eigenes Verzeichnis und eigene Threads; nichts führt von einem in den anderen. Suche, Links, Tags, Bases, Papierkorb und Verlauf gelten immer nur für den geöffneten. Konto und Geräte gelten für alle zusammen.

**Server**

- Der erste Vault ist der von `--notes` oder `--demo`. Weitere legt die Website an. Sie haben eine feste Kennung (UUID) und eine Nummer, von der die Farbe abhängt.
- **Anlegen:** Der Name wird auch der Name des Ordners. Gibt es in `<vaults>` schon einen Ordner mit diesem Namen, der zu keinem Vault gehört, übernimmt der neue Vault ihn mit allem, was darin ist. So kommt ein vorhandener Ordner hinein. Gehört er schon zu einem, heißt der neue Ordner `Name 2`.
- **Umbenennen** ändert nur die Anzeige, nie den Ordner. Zwei Vaults dürfen nicht gleich heißen. Höchstens 60 Zeichen und 50 Vaults.
- `Vaults::find` ist der einzige Weg von außen zu einem Vault. Solange es nur einen Nutzer gibt, gehören ihm alle. Später wird genau dort geprüft, wer Mitglied ist; wer es nicht ist, bekommt dieselbe Antwort wie bei einem Vault, den es nicht gibt (404 `unknown_vault`).
- Ein abgemeldetes Gerät verliert die Verbindung in allen Vaults.
- `<vaults>` darf nicht im Ordner von `--notes` liegen, sonst stünden alle Notizen auch im ersten Vault.
- Löschen lässt sich ein Vault noch nicht.

| Weg | Inhalt |
|---|---|
| `POST /api/v1/vaults` | `{name}` → `{id}` |
| `POST /api/v1/vaults/{vault}` | `{name}`: umbenennen |
| `/api/v1/vaults/{vault}/…` | alles, was zu einem Vault gehört, siehe „Abgleich“ |

Fehler: `name_invalid`, `name_taken`, `too_many`. Nach jeder Änderung bekommen alle Fenster `{"t":"vaults","list":[{"id","name","number"}]}`; die Liste steht auch in `session`.

**Website**

- Ein Fenster zeigt genau einen Vault. Wechseln heißt immer: Die Seite lädt neu. So kann im Speicher nichts von einem in den anderen geraten.
- Die Adresse nennt den Vault: `#<Vault>/<Notiz>:<Stelle>`. Eine Adresse ohne Vault stammt aus der Zeit davor und meint den ersten. Ohne Adresse öffnet sich der zuletzt benutzte.
- Ab dem zweiten Vault steht sein Name neben dem Titel, und oben ist eine Linie in seiner Farbe.
- Jeder Vault hat auf dem Gerät eigene Datenbanken und eigene Einstellungen: zuletzt geöffnete Notizen, Arten von Eigenschaften, „Alle Anhänge behalten“. Ein Vault kommt erst auf das Gerät, wenn er dort zum ersten Mal geöffnet wird. Ohne Verbindung lässt sich deshalb nur zu einem wechseln, der schon einmal offen war, und nur mit HTTPS oder `localhost`, weil die Seite dabei neu lädt.
- **Was in einem anderen Vault wartet,** geht nicht vergessen. Text und neue Notizen sendet `others.ts` über eine eigene Verbindung, ohne dass jemand den Vault öffnet. Es ändert auf dem Gerät nur, was der Server bestätigt hat. Anhänge und was der Server nicht annimmt, warten, bis der Vault geöffnet wird; die Anzeige oben und die Liste der Vaults sagen das, und das Abmelden warnt davor.
- Kennt der Server den Vault aus der Adresse nicht, öffnet sich der erste. Was auf dem Gerät zu einem Vault gehört, den der Server nicht mehr kennt, bietet die Website als „früherer Vault“ zum Herunterladen an.

## Datei und Text

- Notizen sind Dateien mit Endung `.md` oder `.base`, klein geschrieben (`.MD` belegt nur den Namen). Eine `.base` wird gespeichert und abgeglichen wie jede Notiz; ihre Endung gehört überall zum Namen, und Umbenennen kann die Endung nicht ändern. Alles andere ändert der Server nie; was er davon als Anhang zeigt, steht unter „Anhänge“.
- Der Text im Yjs-Dokument hat nur `\n`. BOM und einheitliches `\r\n` merkt sich die Datenbank und setzt sie beim Schreiben wieder ein. (Der Editor zählt `\r\n` als ein Zeichen; mit `\r` im Text lägen die Positionen daneben.)
- Kein gültiges UTF-8, gemischte Zeilenenden oder einzelne `\r`: keine Notiz. Die Datei bleibt unberührt und wird als Problem gemeldet.
- Größer als 1 MB: ebenso. Der Editor nimmt keine Änderung an, die eine Notiz über 1 Million Zeichen bringt.
- Zwei Pfade sind gleich, wenn sie nach NFC und Kleinschreibung gleich sind (`path_key`). Neue Namen aus der Website prüft `check_path`. Verboten sind dort auch Kurznamen wie `VAULT~1`: Windows meint damit einen langen Namen, hier `.vault`.
- Ein Link meint die Notiz, deren ganzer Pfad sein Ziel ist oder auf `/` + Ziel endet (verglichen mit `path_key`; endet es weder auf `.md` noch auf `.base`, wird `.md` ergänzt); passen mehrere, gewinnt der kürzeste Pfad (gezählt wie `length` in JavaScript), dann der alphabetisch erste.
- Links sind `[[Ziel]]`, `![[Ziel]]`, `[Text](Ziel.md)` und `![Text](Ziel.md)`, auch im Kopfbereich, nicht in Code. Bei den letzten beiden ist das Ziel prozentkodiert oder steht in `<…>`; was einen Doppelpunkt hat oder mit `//` beginnt, führt ins Internet. `/`, `./` und `../` am Anfang zählen nirgends. Im Kopfbereich steht ein Apostroph in einem Text in einfachen Anführungszeichen doppelt, wie YAML es verlangt. Server und Website lesen Links mit eigenem Code, aber nach denselben Beispielen: `crates/vault-md/tests/links.json`.
- Beim Umbenennen werden alle Links auf die Notiz angepasst, der Rest jeder Datei bleibt Zeichen für Zeichen gleich. Würde ein Link auf eine *andere* Notiz danach die umbenannte meinen, bekommt er so viele Ordner dazu, dass er weiter seine Notiz meint. Nur wenn so ein Ordner `#`, `|`, `[` oder `]` im Namen hat (das geht nur von außen), bleibt ein `[[…]]` stehen, denn dafür gibt es keine Schreibweise. Notizen im Papierkorb und Links hinter einem nie geschlossenen Codeblock werden nicht angepasst.
- Auch im Yjs-Text ändert das Umbenennen nur die Ziele der Links. So bleibt, wo es ist, was jemand gleichzeitig daneben schreibt.
- Der Server liest dafür nicht alle Notizen. Umbenennen kann nur Links ändern, deren Name so endet wie der alte oder der neue Pfad der Notiz; welche Notizen solche haben, steht in `doc_links`. Diese Liste entsteht nebenbei alle 30 Sekunden, was fehlt, holt das Umbenennen selbst nach. Das Ergebnis ist dasselbe, als läse er alle; ein Zufallstest vergleicht beides.

## Datenbank

SQLite, `journal_mode=WAL`, `synchronous=FULL`, `locking_mode=EXCLUSIVE`: Ein zweiter Server auf derselben Datenbank startet nicht.

Jeder Vault hat eine eigene Datenbank mit diesem Aufbau:

- `meta(key, value)`: `schema`, `vault` (UUID, neu bei neuer Datenbank), `seq`, `demo` (ob sie Beispielnotizen enthält; der Server startet nur in derselben Art wieder), `trash_since` (die Frist im Papierkorb beginnt frühestens hier, siehe „Papierkorb“), `cleaned_at` (wann der Server ihn zuletzt durchgesehen hat), `vacuum` (nach einer Übernahme ist die Datei noch zu verkleinern).
- `docs`: `id` (UUIDv7, 16 Byte), `path`, `path_key` (eindeutig unter nicht gelöschten), `bom`, `crlf`, `state` (ganzer Yjs-Zustand), `seq`, `created_at`, `edited_at`, `deleted_at`, `unsaved_since` (seit wann eine Änderung noch in keiner Fassung steht),
  `created_at` und `edited_at` kommen beim Einlesen einer neuen Datei von der Datei selbst. Ist sie jünger als ihre letzte Änderung (eine Kopie), gilt diese für beides.
  `disk_path`, `disk_hash`, `disk_state`, `disk_seq` (was zuletzt sicher im Ordner stand),
  `write_path`, `write_hash`, `write_state`, `write_seq` (ein begonnener Schreibvorgang),
  `purge` (soll endgültig weg, sobald der Ordner nichts mehr davon hat).
  `disk_state` und `write_state` fehlen, wenn sie gleich `state` sind; ob es sie gibt, sagen `disk_path` und `write_path`. Bevor sich `state` ändert, wird der alte dort eingetragen, im selben Schritt.
- `revisions(id, doc_id, created_at, kind, path, step, base, hash, size, data)`: die Fassungen, siehe „Verlauf“.
- `steps(id, created_at, kind, user_id, device_id, doc_id, from_path, to_path, links, notes, mark, data, undone, after_rev)`: was in einem Zug geschah, siehe „Schritte“. `after_rev` ist die letzte Fassung von damals.
- `marks(id, name, created_at, auto, user_id, device_id, missing)` und `mark_docs(mark_id, doc_id, rev_id, path)`: Stände des ganzen Vaults. `rev_id` fehlt, wenn der Text leer war.
  Nummern von Fassungen, Schritten und Ständen vergibt die Datenbank nie ein zweites Mal: Ein offenes Fenster mit einer alten Nummer trifft sonst etwas anderes.
- `purged(doc_id, seq, at)`: nur die Nummern der endgültig gelöschten Notizen.
- `kept(name, doc_id, path, hash, state)`: ersetzte Dateien, in die noch jemand schreiben könnte (siehe „Aufheben“). Ohne `doc_id` ist die Notiz endgültig gelöscht.
- `authorship`: siehe [anmeldung.md](anmeldung.md).
- `runs(id, run, seq)`: jeder Start des Servers mit einer zufälligen Kennung und dem Stand von `seq` dabei, die letzten 1000. Daran erkennt der Server, ob jemand diese Datenbank meint, siehe „Nur was sich geändert hat“.
- `doc_links(doc_id, names)`: zu jeder Notiz die letzten Teile der Namen, auf die sie verlinkt, je als Zahl mit 4 Byte. `meta.links_seq` sagt, bis wohin sie gelesen sind, `meta.links_rules`, nach welcher Fassung der Regeln (`RULES` in `links.rs`; steigt sie, werden alle neu gelesen).

In `accounts.db` stehen `users`, `recovery_codes`, `passkeys`, `devices` (siehe [anmeldung.md](anmeldung.md)) und `vaults(number, id, name, folder)`.

Ändert sich der Aufbau (`schema`, jetzt 4), stellt der Server eine ältere Datenbank beim Start um. Vorher legt er eine Kopie `<Datenbank>-schema-<alt>.db` daneben; nach 30 Tagen löscht er sie. Beim Schritt von 2 auf 3 zieht das Konto nach `accounts.db` um; angemeldete Geräte bleiben angemeldet. Beim Schritt auf 4 wird jede Fassung neu gespeichert, sofort wieder gelesen und mit der alten verglichen, bevor die alten gehen; ihre Nummern bleiben. Alles geschieht in einer Transaktion: Nach einem Absturz ist die Datenbank ganz die alte oder ganz die neue. Danach wird die Datei verkleinert; misslingt das oder bricht es ab, holt es der nächste Start nach. Ein älterer Server öffnet die neue nicht mehr.

`seq` ist ein Zähler für die ganze Datenbank. Jede wirksame Änderung an einer Notiz (Text, Pfad, Löschen, Wiederherstellen) erhöht ihn, und die Notiz bekommt den neuen Wert.

Alle Befehle laufen nacheinander im Datenbank-Thread. Was gleichzeitig wartet, kommt in eine gemeinsame Transaktion. Erst nach dem Commit gehen Bestätigungen und Meldungen hinaus, in Commit-Reihenfolge. Scheitert der Commit, wird der Zwischenspeicher verworfen, nichts bestätigt und jede Verbindung geschlossen; die Geräte senden dann erneut.

Jede eigene Textänderung des Servers (Einlesen, Links anpassen, Fassung wiederherstellen) nutzt eine frische zufällige Yjs-Client-ID.

## Verzeichnis

Damit ein Gerät nicht alle Texte haben muss, weiß der Server von jeder Notiz, was darin steht: Links, Tags, weitere Namen, Eigenschaften und die Größe des Textes. Außerdem sucht er in den Texten. Beides steht in einer zweiten Datenbank je Vault, `<Datenbank>-index.db` (aus `vault.db` wird `vault-index.db`), mit eigenem Thread.

- **Es gilt immer die Datenbank der Notizen.** Im Verzeichnis steht nur, was sich daraus neu berechnen lässt. Fehlt die Datei, ist sie beschädigt, stammt sie von einer anderen Fassung (`VERSION` in `index.rs`) oder passt sie nicht zur Datenbank, weil jemand eine ältere zurückgespielt hat (`runs`), entsteht sie neu. Ob sie beschädigt ist, merkt der Server, sobald etwas nicht zu lesen ist; er prüft nicht bei jedem Start die ganze Datei.
- **Speichern wartet nie darauf.** Der Datenbank-Thread sagt nach jedem Commit nur, dass sich etwas geändert hat. Der Thread des Verzeichnisses holt sich die geänderten Notizen in kleinen Stücken (höchstens 100 Notizen oder etwa 1 MB) und merkt sich mit jedem Stück in derselben Transaktion, wie weit er ist. Nach einem Absturz macht er dort weiter. Wird laufend geschrieben, macht er zwischen zwei Durchgängen eine halbe Sekunde Pause, bei großen Notizen so lange, wie das Lesen gedauert hat.
- **Dasselbe wie im Browser.** Links, Tags und Eigenschaften liest derselbe Code wie auf dem Gerät: Die gebaute Website enthält ihn als `server/facts.js`, der Server führt ihn in einer eingebauten JavaScript-Umgebung aus, ohne Zugriff auf Dateien, Netz oder Uhr und mit Grenzen für Speicher und Zeit. Eine Notiz, an der er scheitert, gilt als leer; in der Ausgabe steht das nicht. Gelesen wird die Datei beim Start. Ist sie dann eine andere, werden alle Notizen nebenbei neu gelesen, und bis dahin gelten die alten Angaben.
- **Ohne `server/facts.js`** oder wenn es nicht läuft, gibt es kein Verzeichnis, `welcome` sagt `"lean":false`, und alles andere geht wie immer. Lässt sich das Verzeichnis zweimal hintereinander nicht anlegen (Platte voll), versucht der Server es alle 10 Minuten.
- **Nummern:** Jede Änderung an Text, Namen oder Angaben einer Notiz bekommt die nächste Nummer `n`. Damit fragt ein Gerät nur nach dem, was neu ist. Das Verzeichnis hat eine zufällige Kennung `gen`; entsteht es neu, ist sie eine andere, und Geräte holen alles noch einmal. Bei jedem Start überspringt `n` viele Nummern: Nach einem Stromausfall können die letzten Änderungen am Verzeichnis fehlen, und ihre Nummern dürfen nicht mit etwas anderem wiederkommen.
- **Papierkorb:** Eine gelöschte Notiz steht nicht im Verzeichnis. Auch hier überschreibt SQLite Gelöschtes (`secure_delete`), und die Datei `-wal` wird danach geleert, sobald niemand mehr liest. Das geschieht kurz nach der Antwort auf „Endgültig löschen“, nicht davor wie in der Datenbank der Notizen; war der Server dazwischen aus, beim nächsten Start.
- **Suche:** Der Server geht die gefalteten Texte (ohne Groß/Klein und Akzente) der Reihe nach durch, mit bis zu 4 Threads auf höchstens der Hälfte der Kerne. Regeln, Reihenfolge und Fundstellen sind dieselben wie im Browser; beide lesen dieselben Beispiele (`crates/vault-md/tests/search.json`), ein Test stellt sie auch über HTTP. Höchstens 2 Suchen je Vault laufen gleichzeitig, jede höchstens 10 Sekunden samt Warten. Fragt dasselbe Fenster etwas anderes oder wartet niemand mehr auf die Antwort, hört die alte auf.

## Verlauf

**Wann.** Eine Fassung entsteht nur, wenn der Text sich von der letzten unterscheidet: beim ersten Einlesen, nach 5 Minuten Ruhe, spätestens alle 30 Minuten während des Schreibens und immer vor einer Änderung von außen, vor dem Löschen, vor dem Wiederherstellen einer Fassung und wenn ein Stand festgehalten wird. `kind` nennt den Anlass: `import`, `edit`, `outside`, `delete`, `revert`, `mark`.

Ändert ein Schritt den Text (`links` beim Umbenennen, `reset` beim Zurücksetzen), steht der Text danach als Fassung mit der Nummer des Schritts (`step`) im Verlauf. Der Text davor steht als `edit` da, falls er noch in keiner Fassung stand. Fassungen aus der Zeit davor, die den Text vor dem Anpassen enthalten, heißen seit der Übernahme `links_before`. `links` ohne Schritt heißt nur, dass die umbenannte Notiz endgültig gelöscht ist.

**Wie gespeichert.** Eine Fassung enthält nur den Unterschied zur vorigen Fassung derselben Notiz (`base`), mit zstd verkleinert. Mindestens jede 50. ist eine ganze, ebenso jede, bei der der Unterschied nicht kleiner wäre. `size` ist die Länge des Textes in Byte, `hash` seine SHA-256-Prüfsumme. Sie wird bei jedem Lesen geprüft. Stimmt sie nicht, gibt es den Text nicht, sondern den Fehler `damaged`; was nicht darauf aufbaut, bleibt lesbar. Nach einer beschädigten Fassung beginnt eine neue ganze. Ist die letzte Fassung einer Notiz beschädigt, wird ihr Text bei der nächsten Gelegenheit noch einmal festgehalten, auch wenn er gleich geblieben ist, und Stände mit der beschädigten bekommen die neue.

**Wer.** Zu jeder Fassung nennt der Server, wer seit der vorigen geschrieben hat (`by`), aus [`authorship`](anmeldung.md). Das ist ungefähr: Was jemand nur gelöscht hat, zählt nicht, und alles zählt zu der Zeit, zu der es beim Server ankam. Die Uhr eines Geräts spielt dafür keine Rolle.

**Reihenfolge.** Was zuerst kam, sagen die Nummern der Fassungen und bei Schritten `after_rev`, nicht die Uhrzeit: Die Uhr des Servers kann verstellt worden sein.

**Schritte.** Umbenennen (`rename`), das Zurücknehmen davon (`undo`) und das Zurücksetzen des Vaults (`reset`) sind je ein Schritt. Ein Umbenennen steht im Verlauf der Notiz, auch wenn kein Link angepasst wurde. Der Server merkt sich dazu die Ziele aller betroffenen Links vorher und nachher, deshalb lässt es sich jederzeit zurücknehmen, auch nach einem Neustart: Notizen, deren Links seither gleich geblieben sind, bekommen genau die alten zurück; ein Link, der den neuen Namen schon vorher meinte, bleibt also. Würde ein alter Link inzwischen eine andere Notiz meinen, wird er stattdessen angepasst wie beim Umbenennen. Auch ein Name, den man in Vault nicht vergeben kann (etwa mit `#`, aus dem Ordner), kommt so zurück. In den anderen werden die Links angepasst wie beim Umbenennen. Es geht nur, solange die Notiz noch so heißt, wie sie danach hieß, und nur einmal. Was im Ordner umbenannt wird, und der Zusatz ` 2` bei belegtem Namen, ist kein Schritt.

**Stände.** Ein Stand hält den ganzen Vault unter einem Namen fest (1 bis 100 Zeichen): von jeder Notiz, die nicht im Papierkorb liegt, den Pfad und die Fassung. Anhänge gehören nicht dazu.

Zurücksetzen auf einen Stand ist eine neue Änderung in einer einzigen Transaktion. Zuerst hält der Server den Stand davor fest, als `Vor dem Zurücksetzen auf „X“` (`auto`), gekürzt auf 100 Zeichen; ist X selbst so ein automatischer Stand, heißt er `Vor dem Rückgängigmachen`. Dann bekommt jede Notiz den Text und den Pfad von damals, auch wenn mehrere ihre Namen getauscht haben. Was es damals nicht gab, kommt in den Papierkorb, was seither gelöscht wurde, kommt zurück. Zurückgenommen wird es, indem man auf den automatischen Stand zurücksetzt. Was seither endgültig gelöscht wurde (auch wenn der Ordner noch nicht damit fertig ist), kann nicht zurückkommen, und eine Notiz, deren Fassung beschädigt ist, behält ihren jetzigen Text; `missing` zählt beides. Einen Stand zu löschen löscht keine Fassung.

**Stände bleiben, bis jemand sie löscht,** auch die automatischen, und mit ihnen alles, was dazugehört: Eine Notiz im Papierkorb, die zu einem Stand gehört, löscht der Server nie von selbst. Deshalb lässt sich ein Zurücksetzen jederzeit zurücknehmen, solange sein automatischer Stand da ist. Nur wer eine Notiz selbst endgültig löscht, nimmt sie auch aus den Ständen. Wird ein Stand gelöscht und hielt nur er noch eine Notiz im Papierkorb, bleibt dort alles noch mindestens 7 Tage.

**Website**

- „Verlauf“ in einer Notiz zeigt ihre Fassungen nach Tagen, mit Anlass und mit den Namen der Geräte. Ohne Anmeldung gibt es keine Namen. Ein Umbenennen steht dazwischen, mit „Rückgängig“, solange es geht. Wie viele Links sich mit geändert haben, steht danach in der Meldung; vorher weiß es niemand genau, denn seit dem Umbenennen können welche dazugekommen sein. Bei Fassungen, die nicht beim Schreiben entstanden, steht vor den Geräten „geschrieben:“, denn gelöscht oder festgehalten hat vielleicht jemand anderes.
- Eine Fassung wird mit dem Text von jetzt verglichen, auf Wunsch mit der davor oder einer anderen. Die ältere steht immer oben oder links. Fassungen aus derselben Minute nennt das Fenster mit Sekunden. Ändert sich der Text von jetzt, während es offen ist, bewegt sich nichts; ein Hinweis bietet „Neu vergleichen“ an oder sagt, dass die Notiz gelöscht wurde. Eine Notiz, die noch geladen wird, lässt sich nicht vergleichen. Verglichen werden zuerst ganze Zeilen, dann die Wörter darin. Ist zu wenig gleich, gilt die ganze Zeile als anders. Was fehlt oder dazukam, zeigen die Zeichen `−` und `+` und ein Strich durch oder unter den Wörtern, nicht nur die Farbe. „Nebeneinander“ gibt es ab 900 Pixel Breite. Gleiche Zeilen sind eingeklappt, sehr lange Texte erscheinen in Stücken. Damit die Seite nie hängen bleibt, ist die Suche nach dem kleinsten Unterschied zeitlich begrenzt; das Ergebnis ist dann gröber, aber nie falsch.
- „Zeigen, wer es geschrieben hat“ geht nur beim Vergleich mit jetzt und ist beim Öffnen aus. Der Server nennt die Zeichen mit ihren Yjs-Nummern, das Gerät sucht sie im Text. Was er nicht weiß, steht als „nicht bekannt“ da. Wer etwas gelöscht hat, weiß niemand.
- „Verlauf“ unter der Notizliste gehört zum ganzen Vault: Stände festhalten, vergleichen, umbenennen, löschen, darauf zurücksetzen, und die letzten Schritte mit „Rückgängig“. Zurücksetzen geht nur aus dem Vergleich heraus oder als „Rückgängig“ eines Zurücksetzens. Vor der Rückfrage holt die Website die Zahlen noch einmal. „Rückgängig“ in der Meldung nach einem Zurücksetzen geht ohne Rückfrage, außer es wurde seither irgendwo weitergeschrieben (`seq`): Das ginge dabei verloren. Geht die Antwort auf ein Zurücksetzen verloren, zeigt das Fenster den Stand neu, sobald wieder eine Verbindung besteht.
- Bevor die Website einen Stand festhält oder zurücksetzt, wartet sie, bis der Server alles hat, was in diesem Fenster geschrieben wurde. Was ein anderes Gerät ohne Verbindung geschrieben hat, kommt später dazu, auch nach einem Zurücksetzen.
- In einer Rückfrage zählt ein Fingertipp oder Klick auf den Knopf, der es wirklich tut, erst nach 0,6 Sekunden. Wer zweimal schnell tippt, bestätigt damit nichts. Für die Tastatur gilt das nicht, denn sie steht auf „Abbrechen“.
- Kommt eine Antwort des Servers spät, ersetzt sie nie ein Fenster, das inzwischen etwas anderes zeigt oder geschlossen ist. Von mehreren gewählten Einträgen zählt der letzte.

## Papierkorb

Eine gelöschte Notiz liegt 30 Tage im Papierkorb, danach löscht der Server sie endgültig, außer sie gehört zu einem Stand (siehe „Stände“). Er sieht jede Stunde nach und nimmt höchstens 100 auf einmal. Für Notizen, die bei der Übernahme einer älteren Datenbank schon im Papierkorb lagen, beginnt die Frist mit der Übernahme.

Die Uhr allein darf nichts löschen. Liegt das letzte Nachsehen (`cleaned_at`) mehr als 2 Tage zurück oder in der Zukunft, war der Server aus, wurde die Uhr verstellt oder ist die Datenbank eine ältere Kopie. Dann löscht er dieses Mal nichts, und alles im Papierkorb bleibt ab jetzt noch mindestens 7 Tage. Ein Server, der immer nur kurz läuft und dazwischen länger als 2 Tage aus ist, leert den Papierkorb also nie von selbst. Dasselbe gilt für die Kopien älterer Datenbanken.

„Endgültig löschen“ (`purge`) geht sofort, aber nur im Papierkorb.

Endgültig heißt: Text, Fassungen, Verfasser, ihre Schritte und ihre Einträge in Ständen und in den Schritten anderer Notizen sind weg. Es bleibt ihre Nummer in `purged`. Gelöschtes überschreibt SQLite mit Nullen (`secure_delete`), und bevor der Server antwortet, leert er auch die Datei `-wal`. Steht der Name der Notiz in Links anderer Notizen, bleibt er dort.

- Hat der Ordner noch eine Datei der Notiz oder einen begonnenen Schreibvorgang, verschwindet sie sofort aus dem Papierkorb, der Rest folgt, sobald der Ordner fertig ist. Das dauert ein paar Sekunden, und solange der Ordner nicht erreichbar ist, entsprechend länger. Kommt in dieser Zeit noch eine Änderung, lebt die Notiz ganz normal wieder auf, mit ihrem Verlauf.
- Von aufgehobenen Dateien bleiben in der Datenbank nur Pfad und Prüfsumme, bis der nächste Durchlauf nachgesehen hat, auch nach einem Neustart. Dann sind auch sie und die Dateien in `.vault/tmp` weg. Hat dort noch jemand hineingeschrieben, wird daraus eine neue Notiz.
- Bis der Ordner fertig ist, bringt nur eine Änderung am Text sie zurück, nicht aber Wiederherstellen oder ein Zurücksetzen des Vaults.
- Hat ein Gerät noch nicht Gesendetes zu ihr, geht das nicht verloren: Der Server antwortet mit `unknown`, das Gerät legt sie neu an und sendet alles, was es davon hat. Die Notiz ist dann auf allen Geräten wieder da, ohne den alten Verlauf. Wer diesen Text geschrieben hat, ist dann „nicht bekannt“: Er kam in einem Stück von einem Gerät, stammt aber vielleicht von mehreren.
- In Backups und in den Kopien `…-schema-<n>.db` steht sie, bis diese ablaufen.

In der Website nennt der Papierkorb zu jeder Notiz den Tag, an dem sie endgültig gelöscht wird, oder dass ein Stand sie braucht. „Endgültig löschen“ und „Papierkorb leeren“ fragen vorher nach und sagen, was mit Anhängen (sie bleiben im Ordner), Ständen, anderen Geräten und Backups ist. „Papierkorb leeren“ löscht nur, was die Liste gerade zeigt, eine Notiz nach der anderen, und nie, was zu einem Stand gehört; die Rückfrage nennt die Zahl. Eine solche Notiz geht nur einzeln, mit einem Hinweis auf die Stände. Bricht die Verbindung dabei ab, sagt eine Meldung, wie weit es kam, und die Liste zeigt nur noch den Rest.

## Abgleich

Ein WebSocket pro Fenster: `/api/v1/vaults/{vault}/sync`, Unterprotokoll `vault-sync.v1`. Steuerung als JSON-Text, Notizinhalte binär. Jede Verbindung bekommt die Liste aller Notizen ihres Vaults und jede Änderung daran. `/api/v1/sync` führt zum ersten Vault, damit auch eine Website von früher noch sendet, was sie hat.

Binär: `Art (1 Byte) | Notiz-ID (16) | Zahl (8, big endian) | Nutzlast`

| Art | Richtung | Bedeutung | Zahl | Nutzlast |
|---|---|---|---|---|
| 1 PULL | Gerät → Server | gib mir, was mir fehlt | 0 | Yjs-Zustandsvektor (leer erlaubt) |
| 2 PUSH | Gerät → Server | meine Änderung | frei gewählte Nummer | Yjs-Update |
| 3 WRITTEN | Gerät → Server | wie PUSH, mit Angabe, wann und wie geschrieben | frei gewählte Nummer | Zeit (8 Byte, ms) \| ohne Verbindung (1 Byte, 0 oder 1) \| Yjs-Update |
| 17 DIFF | Server → Gerät | Antwort auf PULL | `seq` der Notiz | Yjs-Update |
| 18 ACK | Server → Gerät | dauerhaft gespeichert | Nummer aus PUSH | `seq` der Notiz (8 Byte) |
| 19 UPDATE | Server → Gerät | Änderung von woanders | `seq` der Notiz | Yjs-Update |
| 20 RESYNC | Server → Gerät | nicht gespeichert, mir fehlen Vorgänger | Nummer aus PUSH | Zustandsvektor des Servers |
| 21 PART | beide | Anfang einer langen Nachricht | 0 | Stück der Nutzlast |

Nutzlasten über 16 KB werden zerlegt: beliebig viele PART mit je höchstens 16 KB, danach die eigentliche Nachricht mit dem letzten Stück. Der Empfänger setzt die Stücke davor. Zwischen den Teilen kommt keine andere binäre Nachricht, JSON darf dazwischen stehen. Auf jedes PART antwortet der Server mit `pong`, und jede ankommende Nachricht gilt als Lebenszeichen. So bricht eine langsame Leitung nicht mitten in einer großen Notiz ab.

JSON vom Gerät:

- `{"t":"hello","proto":1,"lean"?,"run"?,"since"?,"seen"?}` als erste Nachricht. `lean` sagt ein Gerät, das nur einen Teil der Texte hat; der Server tut deswegen nichts anders. Die letzten drei nennt nur ein Gerät, das die Liste schon hat, siehe „Nur was sich geändert hat“.
- `{"t":"create","id","path"}`: anlegen. Gelingt immer: Der Server ersetzt verbotene Zeichen, kürzt und hängt bei belegtem Pfad ` 2`, ` 3` … an. Die Antwort ist immer `doc`, bei einer inzwischen gelöschten ID `gone`.
- `{"t":"rename","id","path"}`: nur mit Verbindung. Passt alle Links auf die Notiz an, auch in ihr selbst.
- `{"t":"undo","id","step"?}`: nimmt das letzte Umbenennen der Notiz zurück, mit `step` ein bestimmtes (oder ein Zurücknehmen).
- `{"t":"purge","id"}`: endgültig löschen, nur aus dem Papierkorb. Die Antwort ist `gone`, auch wenn sie schon endgültig gelöscht war.
- `{"t":"delete","id"}`, `{"t":"restore","id"}`: nur mit Verbindung.
- `{"t":"revert","id","rev"}`: Text einer Fassung wiederherstellen, als neue Änderung. Eine gelöschte Notiz lebt dabei wieder auf.
- `{"t":"ping"}`

`rename`, `undo`, `delete`, `purge`, `restore` und `revert` tragen eine Nummer `"re"`. Der Absender bekommt sie in genau einer Antwort zurück, in `doc`, `gone` oder `refused`, auch wenn sich nichts geändert hat. Diese Antwort kommt zusätzlich zu den Meldungen, die an alle gehen, und nach ihnen. Nur sie beendet das Warten; eine Meldung ohne die Nummer sagt nichts über den eigenen Auftrag. Beim Umbenennen nennt sie außerdem, wie viele Links in wie vielen Notizen angepasst wurden: `"links"`, `"notes"`.

Was `undo` tut, steht unter „Schritte“. Heißt die Notiz inzwischen anders oder ist es schon zurückgenommen: `refused` mit `renamed_since`.

JSON vom Server:

- `{"t":"signin","name"}`: Ein neues Gerät hat sich angemeldet.
- `{"t":"welcome","vault","user","seq","run","docs":[{"id","path","seq","created","edited"}],"partial"?,"gone"?,"size":{"notes","bytes"},"lean","problems":[…],"files":[…],"attachments"}`: die vollständige Liste der nicht gelöschten Notizen, mit `partial` nur die geänderten. `size` sagt immer, wie viele Notizen es gibt und wie groß sie zusammen sind (die Yjs-Zustände, also etwas mehr als der Text). `lean` sagt, ob es ein Verzeichnis gibt, ein Gerät also ohne alle Texte auskommt. `user` steht nur mit Anmeldung darin. `files` ist die Liste der Anhänge oder `null`, solange der Server sie noch nicht kennt; `attachments` ist der Ordner für neue.
- `{"t":"doc","id","path","seq","created","edited"}`: angelegt, umbenannt oder wiederhergestellt (`created` und `edited` in Millisekunden seit 1970); geht an alle, auch an den Absender. Enthält nie Inhalt, und der Server schickt dafür auch kein UPDATE; wer den Inhalt nicht hat, holt ihn mit PULL.
- `{"t":"gone","id","seq"?}`: gelöscht. `seq` steht in der Meldung an alle.
- `{"t":"refused","id","op","reason"}`: `op` ist `push`, `pull`, `rename`, `undo`, `delete`, `purge`, `restore` oder `revert`, `reason` ist `path_taken`, `path_invalid`, `renamed_since`, `not_deleted`, `damaged`, `unknown`, `too_large` oder `broken`.
- `{"t":"problems","list":[…]}`: Hinweise zum Ordner, ersetzt die vorige Liste.
- `{"t":"files","all"?,"set":[{"path","v","size","w"?,"h"?}],"gone":[Pfade]}`: neue, geänderte und verschwundene Anhänge. Mit `all` gibt es keine anderen als die in `set`.
- `{"t":"facts","gen","n"}`: Im Verzeichnis gibt es Neues bis zur Nummer `n`. Gesammelt, höchstens etwa zweimal in der Sekunde. Wer es nicht braucht, beachtet es nicht.
- `{"t":"pong"}`

**Nur was sich geändert hat.** Ein Gerät, das die Liste schon hat, muss sie nicht ganz noch einmal bekommen. Es merkt sich `run` und `seq` des letzten `welcome`, das es vollständig gespeichert hat, und nennt sie als `run` und `since`; dazu als `seen` die höchste `seq`, die es überhaupt schon gesehen hat (in `welcome`, `doc`, `gone`, UPDATE, DIFF oder ACK). Kennt der Server diesen Stand, enthält `welcome` `"partial":true`, in `docs` nur, was seither anders ist, und in `gone` die Nummern der Notizen, die seither in den Papierkorb kamen oder endgültig gelöscht wurden. Danach weiß das Gerät genau dasselbe wie nach einer vollständigen Liste.

- Im Zweifel ist die Liste vollständig: wenn eine der drei Angaben fehlt, `run` unbekannt ist oder eine Zahl höher ist als alles, was es bis zum Ende dieses Laufs gab. Eine zurückgespielte ältere Kopie kann mit ihren Nummern schon weiter sein als das Gerät und trotzdem nichts von dem wissen, was es gesehen hat; an der Zahl allein wäre das nicht zu erkennen.
- Eine Website von früher schickt nur `hello` mit `proto` und bekommt immer alles. Ein Gerät mit allen Notizen tut das ebenso.

Regeln des Servers:

- Welcome-Liste und Anmeldung für UPDATEs geschehen in einem Schritt; dazwischen geht nichts verloren.
- PUSH ohne Wirkung (schon bekannt): ACK mit der aktuellen `seq`, kein UPDATE.
- PUSH mit fehlenden Vorgängern: nichts speichern, RESYNC. Das Gerät sendet dann alles, was dem Zustandsvektor fehlt.
- PUSH auf eine gelöschte Notiz: Ändert er den Text, lebt die Notiz wieder auf (Pfad belegt: Zusatz ` 2`), `doc` an alle und danach das UPDATE an die anderen. Sonst ACK und `gone`. Das UPDATE geht bei jeder wirksamen Änderung hinaus, auch wenn die Notiz gelöscht bleibt: Ein Gerät, das sie wegen eigener Änderungen behalten hat, würde sonst etwas verpassen.
- PULL auf eine gelöschte Notiz: `gone`. Auf eine unbekannte: `refused` mit `unknown`.
- Unverständliches (unbekannter Befehl, kein `hello`): Die Verbindung wird geschlossen, die anderen laufen weiter.
- Ein Update über 16 MB oder ein Text über 8 MB: `refused` mit `too_large`. Das Gerät sendet diese Notiz nicht mehr und sagt das.
- Ein Update darf nur enthalten, woraus der Text einer Notiz besteht: Zeichen und Löschungen im Text `md`. Alles andere, auch Unlesbares: `refused` mit `broken`, nichts wird gespeichert. Das Gerät verhält sich wie bei `too_large`. (Der Server prüft das, bevor yrs das Update liest: Tief verschachtelte Werte würden sonst den ganzen Server beenden.)
- PUSH auf eine unbekannte ID: `refused` mit `unknown`. Das Gerät sendet `create` und danach den ganzen Zustand.
- Läuft die Warteschlange einer Verbindung voll, wird sie geschlossen.

HTTP, Zeiten in Millisekunden seit 1970, Neuestes zuerst. `…` steht für `/api/v1/vaults/{vault}`:

- `GET …/docs/{id}/revisions`: `[{"id","at","kind","path","size","step"?,"by"}]`. Dazwischen stehen Umbenennungen, ohne `id`: `{"step","at","kind":"rename"|"undo","from","to","links","notes","undone","by"}`. `by` ist eine Liste aus `{"source","device"?,"offline"?}`; `device` ist der Name des Geräts oder `null`, wenn der Server es nicht mehr kennt.
- `GET …/revisions/{rev}`: der Text, sonst 404, oder 500 mit `{"error":"damaged"}`
- `GET …/docs/{id}/authors`: `[{"client","start","until","at","source","device"?,"offline"?}]`: von wem welche Zeichen stammen, gezählt wie Yjs, auch schon gelöschte. Wo sie im Text stehen, weiß das Yjs-Dokument auf dem Gerät.
- `GET …/steps`: die letzten 200 Schritte, `[{"id","at","kind","from"?,"to"?,"links","notes","mark"?,"undone","doc"?}]`. Bei `reset` ist `to` der Name des Standes und `mark` der automatische Stand davor; er fehlt, wenn dieser gelöscht wurde.
- `GET …/marks`: `[{"id","name","at","auto","notes","missing"}]`, `POST …/marks` mit `{"name"}`: festhalten → `{"id"}`
- `POST …/marks/{id}` mit `{"name"}`: umbenennen, `DELETE …/marks/{id}`: löschen
- `GET …/marks/{id}/changes`: was Zurücksetzen jetzt täte, `{"changed":[{"id","path","rev"}],"back":[{"id","path","rev"}],"trash":[{"id","path"}],"renamed":[{"id","from","to"}],"missing","seq"}`. `seq` ist der Zähler des Vaults in diesem Moment. `rev` ist die Fassung mit dem Text von damals, `null`, wenn er leer war.
- `POST …/marks/{id}/reset`: zurücksetzen → `{"step","mark","changed","back","trash","renamed","missing","seq"}`, hier als Zahlen; `mark` ist der automatische Stand, `seq` der Zähler danach. Ist er in `changes` später derselbe, hat seither niemand etwas geändert.
- Fehler dabei: `name_invalid` (400), `unknown` (404). Ändern darf nur die eigene Website (`Origin` muss zu `Host` passen).
- `GET …/trash`: `[{"id","path","at","until","marks"}]`, `until` ist der Tag, an dem sie endgültig gelöscht wird. `marks` sagt, zu wie vielen Ständen sie gehört; ist es mindestens einer, ist `until` `null`
- `GET …/facts?gen=&since=&limit=`: was sich im Verzeichnis geändert hat, die ältesten Änderungen zuerst: `{"gen","n","more","set":[{"id","n","seq","size","links","tags","aliases","properties"}]}`. `gen` und `since` sind `gen` und `n` aus der letzten Antwort; ohne sie, mit einer anderen `gen` oder einer Zahl, die es nie gab, kommt alles. Bei `more` geht es mit `since` = `n` weiter. `limit` ist ohne Angabe 1000, höchstens 10.000, und eine Antwort hat höchstens etwa 4 MB. `seq` ist die Fassung der Notiz, aus der die Angaben stammen, `size` die Länge ihres Textes in Byte. Was im Papierkorb liegt oder weg ist, steht hier nicht; das sagen `welcome` und `gone`.
- `GET …/search?q=&limit=&window=`: `{"total","found":[{"id","score","lines":[{"from","text","before","after","hits":[{"from","to"}]}],"more"}],"indexed","notes"}`. `lines` sind die ersten 3 Zeilen mit Fundstellen, `more` zählt die übrigen. Stellen sind gezählt wie in JavaScript (UTF-16) und gelten für die ganze Notiz; je Zeile höchstens 100. Ist `indexed` kleiner als `notes`, sind noch nicht alle durchsucht. `limit` ist ohne Angabe 50, höchstens 1000. `window` ist ein beliebiger Name des Fensters (höchstens 100 Zeichen): Seine nächste Frage ersetzt die vorige. Mit Anmeldung zählt das Gerät dazu; ohne Anmeldung und ohne `window` ersetzt keine Frage eine andere.
- Fehler bei beiden: `no_index` (404), `too_long` (400, `q` über 1000 Byte), `replaced` (409), `too_slow` (503). Antworten gehen mit gzip hinaus, wenn der Browser das kann.
- `GET …/files/{Pfad}` und `PUT …/uploads/{id}`: siehe „Anhänge“
- `GET /api/v1/health`: 200, wenn alle Datenbanken antworten, sonst 503. Geht unter jedem `Host` und ohne Anmeldung.
- `GET /api/v1/session` und alles rund ums Konto: siehe [anmeldung.md](anmeldung.md). Mit Anmeldung antworten alle Wege zu Notizen ohne sie mit 401.
- Antworten unter `/api/` darf der Browser nie behalten (`no-store`).
- sonst die Website, Unbekanntes ergibt 404. Dateien unter `/assets/` darf der Browser für immer behalten, alles andere fragt er jedes Mal neu an. Die Dateien der Website gehen mit gzip hinaus, wenn der Browser das kann.

## Gerät

IndexedDB `vault-<vault>` (mit Anmeldung `vault-<vault>-<Nutzer>`): `docs {id, path, seq, isNew, created, edited}`, `updates {doc, data, pending}` (nur anhängen; mit `pending: 1` auch `path`, falls die Zeile in `docs` schon weg ist, und `at` und `offline` für WRITTEN) und in `meta` die höchste gesehene `seq`. Was dort noch steht, sobald ein Gerät nicht mehr alle Notizen hat, steht unter „Nur was gebraucht wird“. In `vault-meta` stehen nur der zuletzt benutzte Vault, die Liste der Vaults und die Nummer dieses Geräts.

Beim Öffnen lädt ein Fenster alles in einer Transaktion in den Speicher (Einträge, noch keine Yjs-Dokumente). Danach zählt für das Fenster nur, was es selbst im Speicher hat; andere Fenster teilen sich mit ihm die IndexedDB, aber nicht den Speicher.

**Eigene Änderungen** werden sofort mit `pending: 1` gespeichert (`durability: "strict"`), dann gesendet. ACK setzt `pending: 0`. Bis zum ACK bleibt jede Änderung im Speicher des Fensters in der Schlange; reißt die Verbindung ab, wird sie mit der nächsten noch einmal gesendet. Die Anzeige „nur auf diesem Gerät“ zählt diese Schlange und das, was andere Fenster noch ausstehen haben. Solange etwas noch nicht gespeichert ist, fragt der Browser beim Schließen nach. Nach der ersten eigenen Änderung bittet die Website den Browser einmal, ihre Daten nicht von selbst zu löschen.

**Wenn das Gerät nicht speichern kann** (Speicher voll, IndexedDB kaputt), läuft der Abgleich weiter, und die Website sagt es. Ein fehlgeschlagener Schreibvorgang beendet nie die Verbindung und erhöht nie eine gespeicherte `seq`. Bestätigt der Server eine Änderung, die hier nicht gespeichert ist, gilt die Notiz als nicht vollständig und wird mit PULL geholt; das DIFF speichert dann den ganzen Stand. Alle 2 Sekunden versucht das Fenster nachzuholen, was fehlt: eigene Änderungen und jede Notiz, bei der etwas nicht gespeichert wurde, mit ihrem ganzen Stand. Erst wenn das gelungen ist, verschwindet der Hinweis, und erst dann übernimmt es wieder Änderungen anderer Fenster. Schließt der Browser die Datenbank, gelten alle laufenden Schreibvorgänge als gescheitert (er meldet sie nicht mehr); das Fenster öffnet sie wieder und speichert alles noch einmal. Verbietet der Browser das Speichern ganz, geht alles andere trotzdem.

**Vollständig** ist eine Notiz in einer Verbindung, wenn die `seq` im Speicher des Fensters der im `welcome` gleicht oder ein DIFF eingetroffen ist. Das gilt auch für selbst angelegte: Nach der Antwort auf `create` folgt immer ein PULL, denn ein anderes Fenster kann sie schon gefüllt haben.

- Nach `welcome`: neue Notizen anlegen, dann Ausstehendes senden, dann alle nicht vollständigen Notizen mit PULL holen. So sind alle Notizen auch ohne Netz da. Hat das Gerät nur, was es braucht, gilt das nur für diese.
- Höchstens 20 PULL sind gleichzeitig ohne Antwort, und die geöffnete Notiz kommt immer als nächste dran. So wartet sie auf einer langsamen Leitung nicht hinter allen anderen.
- Unter dem Ausstehenden sind auch Änderungen anderer Fenster. Das Fenster nimmt sie zuerst in seinen Speicher auf, denn der Server schickt sie ihm nicht zurück.
- Alle 2 Sekunden sieht jedes Fenster nach, ob andere etwas ausstehen haben: Änderungen oder neue Notizen. Steht dasselbe beim nächsten Mal noch da, ist das andere Fenster geschlossen oder ohne Verbindung, und dieses übernimmt es wie nach `welcome`. Dafür liest es nicht alle Notizen: Die Nummer einer Notiz beginnt mit der Zeit, zu der sie entstand, also reichen die Nummern seit dem letzten Mal, mit einer Minute Spielraum. Weil eine Uhr auch zurückgestellt werden kann, sieht es einmal in der Minute alle Nummern durch.
- Bei `doc` für eine nicht vollständige Notiz: sofort PULL. `doc` erhöht nie die gespeicherte `seq` der Notiz, weil es keinen Inhalt bringt.
- Reißt die Verbindung ab, während das Gerät noch etwas speichert, gilt danach nichts mehr als gefragt oder gesendet. Die nächste Verbindung fragt und sendet neu.
- UPDATE für eine nicht vollständige Notiz wird verworfen. Das DIFF kommt später und enthält es.
- Ein DIFF speichert nicht den Unterschied, sondern den ganzen Stand, den das Fenster danach hat, zusammen mit der `seq` in einer Transaktion. Eigene Änderungen, die noch nicht gespeichert sind, werden vorher mit `pending: 1` gespeichert; gelingt das nicht, bleibt der alte Stand. Kommen viele DIFF hintereinander, stehen mehrere Notizen in einer Transaktion: Während eine läuft, sammeln sich die nächsten, höchstens etwa 100. Dass alles geladen ist, sagt die Website erst, wenn es auch gespeichert ist.
- UPDATE und ACK schreiben Eintrag und `seq` in einer Transaktion. Die `seq` steigt nur, wenn die Notiz vollständig ist und die Zeile in `docs` noch da ist und mindestens die `seq` hat, die das Fenster vorher im Speicher hatte; sonst bleibt sie, wie sie ist, und die Notiz wird beim nächsten Mal geholt.
- Fehlt eine Notiz im `welcome` oder kommt `gone`: lokal entfernen, aber nur, wenn nichts aussteht und die gespeicherte `seq` nicht neuer ist als alles, was dieses Fenster auf dieser Verbindung gesehen hat. Steht etwas aus, bleibt alles liegen und wird gesendet, auch wenn es aus einem anderen Fenster stammt. Kennt der Server es schon, antwortet er wieder mit `gone`.
- Hat ein anderes Fenster die Notiz so entfernt, während dieses ohne Verbindung weiterschreibt, wäre eine einzelne Änderung ohne den Rest des Textes nicht mehr lesbar. Fehlt nach dem Speichern die Zeile in `docs`, bekommt der Eintrag deshalb den ganzen Text. Trifft ein Fenster doch auf eine Änderung, zu der der Rest überall fehlt, hängt es an den Text der Notiz an, was sich davon noch lesen lässt.
- Kommt eine gelöschte Notiz sofort zurück, tippt man noch einen Augenblick im alten Editor. Diese Änderung gilt auch für die neue Notiz. Ein offenes Blatt bleibt offen.
- Kommt auf eine Änderung zum zweiten Mal RESYNC, fehlt auch diesem Fenster der Vorgänger: Ein anderes Fenster konnte ihn nicht speichern und muss ihn selbst bringen. Die Änderung bleibt in der Schlange und wird wieder gesendet, sobald zu der Notiz etwas ankommt.
- `refused` für `push` mit `too_large` oder `broken`: Die Änderungen bleiben in der Schlange, und bis zum nächsten Laden der Seite sendet das Fenster für diese Notiz nichts mehr. Die Website sagt das.
- Zusammenfassen alter Einträge geschieht in einer Transaktion und nur mit Einträgen ohne `pending`.

### Nur was gebraucht wird

Ein kleiner Vault liegt ganz auf jedem Gerät, wie bisher und ohne eine einzige zusätzliche Frage an den Server. Ist er groß, hat ein Gerät von allen Notizen nur die Liste und die Angaben des Servers (Links, Tags, weitere Namen, Eigenschaften, siehe „Verzeichnis“), den Text aber nur von einem Teil.

**Die Wahl** gilt je Vault und Gerät und steht im Fenster „Stand“: „Automatisch“, „Alle Notizen auf diesem Gerät“, „Nur was ich brauche“. Automatisch heißt: alle, bis der Vault größer ist als die Grenze (`LIMIT` in `lean.ts`, woher sie kommt, steht unten). Darüber räumt das Gerät auf. Erst unter 80 % der Grenze holt es wieder alle, damit es an der Grenze nicht hin und her wechselt. Umschalten geht jederzeit, auch ohne Verbindung und mitten im Laden, ohne die Seite neu zu laden. Andere Fenster desselben Browsers folgen nach höchstens 2 Sekunden. Kennt der Server das alles nicht (kein `size` im `welcome`), hat das Gerät alle Notizen und zeigt keine Wahl. Kennt er es, kann aber gerade nicht (`"lean":false`), bleibt ein Gerät, wie es ist: Alles auf einmal zu holen wäre das Letzte, was ein Server mit einem kaputten Verzeichnis braucht.

**Geholt** wird ein Text, wenn ihn jemand öffnet, wenn er in der offenen Notiz eingebettet ist (so tief, wie die Seite Embeds zeigt), wenn eine Vorlage, ein Vergleich, der Verlauf oder Vorschläge für Überschriften ihn brauchen, und für alles unter „Offline behalten“. Das sind einzelne Notizen oder Ordner, immer mit dem, was darin eingebettet ist; eine neue Notiz im Ordner kommt von selbst dazu. Die offene Notiz ist immer als nächste dran, danach das, worauf jemand wartet.

**Ein fehlender Text ist nie ein leerer.** Solange er nicht da ist, steht an seiner Stelle „Wird geladen …“ oder, ohne Verbindung, „Diese Notiz ist nicht auf diesem Gerät“, und es gibt keinen Editor. `textOf` und `textNow` werfen einen Fehler, statt einen leeren Text zu liefern. Wer schreiben will (Vorlage, neuer Name für einen Anhang), wartet vorher auf den Text.

**Geräumt** wird, was am längsten nicht benutzt wurde, sobald mehr als 1000 Texte oder 20 Millionen Zeichen hier liegen (`KEEP`), und die Hälfte davon, wenn der Speicher voll ist. Es bleibt immer:

- was noch nicht gesendet ist, gerade gespeichert oder gesendet wird, vom Server abgelehnt wurde oder ihm noch fehlt; auch wenn es aus einem anderen Fenster stammt,
- was in diesem Fenster seit dem Laden der Seite offen war (Rückgängig soll weiter gehen), die offene Notiz und was sie einbettet,
- was in irgendeinem Fenster in den letzten 10 Minuten benutzt wurde,
- was auf „Offline behalten“ steht, und Notizen, auf die ein Anhang wartet, der noch hochgeladen wird.

Geräumt wird nur mit Verbindung und nur, wenn der Text genau die `seq` hat, die der Server nennt. Zeile und Einträge verschwinden in einer Transaktion, die vorher nachsieht, ob inzwischen etwas aussteht oder jemand die Notiz benutzt hat. Schreibt ein Fenster ohne Verbindung in einer Notiz weiter, die ein anderes geräumt hat, bekommt der Eintrag den ganzen Text, wie bei einer entfernten Notiz.

Ist das Gerät voll, wenn es von allen Notizen auf einen Teil wechselt, passt die gepackte Liste vielleicht nicht mehr hinein. Dann gehen zuerst Texte: Ihre Zeilen in `docs` bleiben mit `seq: null` als Liste stehen, und das Fenster versucht alle 10 Sekunden, die gepackte Liste zu speichern. Gelingt das, bekommen in derselben Transaktion auch die Zeilen in `docs` den Pfad und die Zeiten, die das Fenster kennt: Was ein `welcome` Neues brachte, das nicht gespeichert werden konnte, kommt nicht noch einmal. Danach holt es die Angaben zu allen Notizen neu, denn ohne die Liste wurden sie nicht gespeichert.

**Gespeichert** wird die Liste in 64 und die Angaben in 512 großen Stücken unter `['list', n]` und `['facts', n]` in `meta`, dazu `lean` (wie das Gerät arbeitet, zu welchem `welcome` und bis zu welcher Nummer `n` die Stücke gehören), `choice` und `used`. Einzelne Zeilen für 50.000 Notizen zu lesen dauert im Browser mehrere Sekunden, die Stücke eine Viertelsekunde. In `docs` stehen dann nur Notizen, deren Text hier ist, und neue. Die Datenbank behält die Nummer 1: Eine höhere würde ein Fenster mit der Website von früher mitten im Schreiben von seinem Speicher trennen, und zurück könnte niemand mehr. Eine Website von früher sieht nur, dass ihr Notizen fehlen, und holt sie. Was sie dabei anlegt, räumt die neue später weg. Hat ein Gerät wieder alle Texte, verschwinden die Stücke.

**Neues** kommt mit jeder Verbindung: `welcome` mit `since` sagt, was an der Liste anders ist, `facts`, was in den Notizen anders ist. UPDATEs für Notizen, deren Text nicht hier ist, werden nicht gespeichert; der Server sagt das Ende davon beim nächsten Mal wieder. Dass alles bis zu einer Nummer da ist, merkt sich das Gerät erst, wenn es gespeichert ist. Sagt das Verzeichnis zu einer Notiz nichts, obwohl es fertig ist, holt das Gerät ihren Text, wenn es wenige sind, sonst einmal alle Angaben neu.

**Die Grenze** liegt bei 5000 Notizen oder 25 MB (gezählt wie `size`; 5000 der erfundenen Notizen sind etwa so viel). Gemessen mit `measure.mjs` und erfundenen Notizen auf einem PC, auf dem nebenbei anderes lief; einzelne Zahlen können deshalb um die Hälfte zu hoch sein. „Vorher“ ist die Fassung vor der Arbeit an großen Vaults, „alle“ und „gebraucht“ sind die beiden Arten von heute. Handy heißt: Chrome am PC mit einem Viertel der Geschwindigkeit.

| | 1000 | 5000 | 10.000 | 20.000 | 50.000 |
|---|---:|---:|---:|---:|---:|
| Handy, neues Gerät, bis alles gelesen ist (s): vorher (nur bis alles da ist) | 13 | 264 | über 900 | über 900 | über 900 |
| … alle | 6,9 | 23 | 42 | 88 | 215 |
| … gebraucht | 4,4 | 10 | 9,4 | 13 | 35 |
| Handy, neu geöffnet, bis alles gelesen ist (s): vorher | 28 | 147 | 322 | 555 | über 858 |
| … alle | 4,1 | 13 | 26 | 50 | 121 |
| … gebraucht | 2,4 | 6,1 | 5,1 | 6,9 | 26 |
| Handy, Arbeitsspeicher der Seite (MB): alle | 19 | 52 | 99 | 186 | 435 |
| … gebraucht | 19 | 51 | 49 | 100 | 229 |
| Handy, Suche nach zwei häufigen Wörtern (s): alle | 0,2 | 0,4 | 0,7 | 2,3 | 5,7 |
| … gebraucht, bis der Server geantwortet hat und alles gezeichnet ist | 0,3 | 0,7 | 1,0 | 1,7 | 5,4 |
| PC, neues Gerät, bis alles gelesen ist (s): vorher (nur bis alles da ist) | 3,0 | 28 | 133 | 509 | über 894 |
| … alle | 1,7 | 4,9 | 8,9 | 17 | 37 |
| … gebraucht | 1,1 | 1,8 | 3,9 | 4,4 | 12 |
| Neu verbunden, empfangen (MB): alle | 0,17 | 0,8 | 1,6 | 3,3 | 8,3 |
| … gebraucht | 0,03 | 0,03 | 0,04 | 0,03 | 0,03 |

Alle Notizen zu haben ist besser, solange es niemand merkt: Dann geht auch ohne Verbindung alles. Der Preis dafür wächst mit jeder Notiz und fällt bei jedem Öffnen an, denn das Gerät liest jedes Mal alle Texte. Bis 5000 Notizen ist selbst das gebremste Handy nach 13 Sekunden fertig und braucht so viel Arbeitsspeicher wie mit einem Teil. Mit 10.000 dauert es bei jedem Öffnen doppelt so lange und fünfmal so lange wie mit einem Teil, bei doppeltem Speicher. Deshalb liegt die Grenze dort, wo der Unterschied anfängt. Sie zählt auch die Menge, weil das Lesen davon abhängt und nicht von der Zahl der Notizen. Auf echten Handys und in Safari ist das nicht gemessen.

**Lebenszeichen.** Alle 20 Sekunden und bei jedem Auftrag sendet das Gerät `ping`. Kommt danach 10 Sekunden lang keine Nachricht, gilt die Verbindung als tot. Bricht sie nach einem Auftrag ab, sagt die Website, dass sein Ergebnis offen ist, statt „geht nur mit Verbindung“.

**Andere Datenbank.** Die höchste gesehene `seq` wird vor dem Verbinden gelesen; geht das nicht, gilt die höchste, die das Fenster selbst gesehen hat. Ist die `seq` im `welcome` kleiner, wurde die Datenbank zurückgesetzt: Das Gerät hört auf abzugleichen, sagt das und verwirft nichts. Nennt `welcome` einen anderen Vault, merkt sich das Fenster den neuen und lädt neu. Liegt im alten noch Ausstehendes, sagt die Website das und bietet diese Notizen als Text an.

**Editor.** Änderungen werden auf ganze Zeichen erweitert, bevor sie das Yjs-Dokument erreichen. Tauscht die Tastatur ein Emoji gegen ein ähnliches, meldet CodeMirror nur die halbe Änderung, und Yjs macht daraus zwei Ersatzzeichen. Die Schnittstelle `EditContext` bleibt abgeschaltet: Mit ihr verdoppelt Chrome unter Android Buchstaben, wenn sich die Notiz während eines Wortes anderswo ändert. Ohne sie geschieht das noch, wenn die Änderung dieselbe Zeile trifft. Deshalb zeigt ein Editor Änderungen von woanders in der Zeile, in der gerade ein Wort entsteht, erst nach dem Wort; ebenso kurz alle, solange CodeMirror den letzten Buchstaben oder Enter noch nicht gelesen hat. Das betrifft nur die Anzeige dieses einen Editors: Yjs-Dokument, IndexedDB und Server haben sie sofort, eigene Änderungen gehen sofort hinaus und werden auf den Stand mit dem Zurückgehaltenen umgerechnet. Bleibt ein Wort lange offen, zeigt seine Zeile so lange den alten Stand. Unter Android lässt CodeMirror die Schreibmarke des Browsers nach jeder Bewegung eine Sekunde lang in Ruhe; wer in dieser Zeit tippt und damit die Zeile neu zeichnet, schriebe an falscher Stelle weiter. Deshalb setzt Vault sie nach jeder Änderung sofort, und auch wenn ein Knopf oder eine Taste etwas auswählt (`keepCursor`). Der Editor eines Abschnitts beginnt mit der Schreibmarke an dessen Ende, nie im verborgenen Teil. Brauchen Embeds sehr großer Notizen zu lange, kommen die übrigen etwas später, damit die Seite nicht einfriert.

**Bedienung.** Es gibt nur ein Blatt. Ein Embed in einem Blatt ersetzt dessen Inhalt, „Fertig“ führt zurück zum äußeren. Liste, Blatt und Dialoge haben je einen Eintrag im Verlauf des Browsers: Die Zurück-Taste schließt zuerst sie und führt dann zur vorigen Notiz an die Stelle, an der man war. Die Adresse nennt die Notiz und, wenn ein Link dorthin führte, die Stelle darin (`#<Vault>/<Notiz>:#Überschrift`), deshalb führt Zurück auch nach einem Sprung in derselben Notiz an den alten Ort. Diese Stellen merkt sich der Tab (`sessionStorage`), die Wahl für Embeds der Browser (`localStorage`). Was man gerade liest, bleibt stehen, wenn darüber etwas höher oder niedriger wird, egal wo die Schreibmarke ist. Darum kümmert sich CodeMirror, auch dort, wo es das von sich aus nicht tut (`keepPlace`).

**Lesen.** Der Editor zeigt eine Notiz so, wie sie gemeint ist: Zeichen wie `**` und `[[` sind ausgeblendet, Tabellen, Checkboxen und Formeln gezeichnet. Wo die Schreibmarke steht, erscheint der Text selbst. Das ändert nie etwas an der Notiz; nur ein Klick auf eine Checkbox tauscht das eine Zeichen in der Klammer. Während die Maustaste gedrückt ist, bleibt die Anzeige, wie sie ist, sonst rutschte der Text unter dem Zeiger weg. Gezeichnet wird nur mit Elementen und Text, nie als HTML aus der Notiz; von HTML-Tags wirken `<br>` und einfache wie `<u>`. Formeln zeichnet MathJax, das erst mit der ersten Formel geladen wird und auch ohne Verbindung da ist. Eigene Befehle (`\newcommand`, `\def`) gelten in der ganzen Notiz und nur dort. Links in Formeln werden entfernt, und eine Formel, die sich zu riesiger Größe entfaltet, wird abgelehnt.

Am Rand einer Zeile steht die Schreibmarke immer außerhalb ausgeblendeter Zeichen, sonst risse Enter einen Link auseinander. Tippen über eine Auswahl macht Vault selbst statt des Browsers: CodeMirror liest die Seite sonst zurück und verliert dabei Zeilenumbrüche hinter gezeichneten Tabellen. Text, der in einer gezeichneten Tabelle markiert ist, lässt sich nur kopieren.

**Links.** Ein Klick oder Tipp öffnet, wohin der Link führt. Steht die Schreibmarke darin, ist er Text: dann mit Strg oder mit Alt+Enter. Führt er zu einer Notiz, die es nicht gibt, bietet die Website an, sie anzulegen; von allein geschieht das nie. Ins Internet führen nur `http`, `https`, `mailto`, `tel` und `obsidian`, immer in einem neuen Tab, der nichts über Vault erfährt. Eine Überschrift wird wie in Obsidian auch gefunden, wenn im Link Satzzeichen fehlen.

**Verlinkt von.** Unter jeder Notiz steht, welche anderen hierher verlinken, mit der Zeile um den Link. Das berechnet jedes Gerät selbst, also auch ohne Verbindung: aus den Texten, die es hat, und für alle anderen aus den Angaben des Servers.

**Alle Notizen zusammen.** Was über alle Notizen gefragt wird (Namen, Reihenfolge, wer wohin verlinkt, Tags), rechnet das Gerät nicht jedes Mal neu aus, sondern hält es mit jeder Änderung aktuell. Es muss immer dasselbe sein wie neu gezählt; das prüft ein Test mit zufälligen Änderungen (`kept.spec.ts`). Namen gelten sofort, der Inhalt eines Textes nach etwa einer halben Sekunde. Gelesen werden die Texte in kurzen Stücken, damit die Seite dabei benutzbar bleibt, und jede Notiz nur einmal, auch wenn noch weitere ankommen.

**Lange Listen.** Bis 500 Einträge steht die ganze Liste in der Seite. Darüber sind es nur die Einträge auf dem Bildschirm, etwa eine Bildschirmhöhe darüber und darunter, der erste, der letzte und die Nachbarn des Eintrags mit dem Tastaturfokus (`rows.ts`). Tab führt deshalb durch alle, und ein Vorleseprogramm erfährt die Nummer des Eintrags und wie viele es sind. Was oben auf dem Bildschirm steht, bleibt dort, wenn darüber Notizen dazukommen oder verschwinden, und die Liste ist beim nächsten Öffnen an derselben Stelle.

**Suchen.** Hat das Gerät alle Notizen, sucht es selbst; der Server hat damit nichts zu tun, und ohne Verbindung geht dasselbe. Hat es nur einen Teil, fragt es dazu den Server, siehe unten. Neues ist nach etwa einer halben Sekunde auffindbar, in sehr langen Notizen nach ein paar Sekunden. Fehlen noch Notizen, sagt die Liste, wie viele.

- Mehrere Wörter müssen alle vorkommen, im Text, im Namen, im Ordner oder in einem weiteren Namen (`aliases` im Kopfbereich). `"…"` (auch „…“) hält Wörter zusammen, `-` schließt aus, `OR` trennt Möglichkeiten und bindet schwächer als das Leerzeichen. `tag:` oder `#`, `path:` (Ordner und Name) und `file:` (Name) schränken ein. Klammern, reguläre Ausdrücke, `section:`, `line:` und Eigenschaften gibt es nicht.
- Groß und klein ist gleich, ß und ss auch. Ohne Akzente getippt findet ein Wort auch die Schreibung mit; mit Umlaut getippt findet es nur diese.
- Durchsucht wird der Text, wie er in der Datei steht: `fett gedruckt` findet `**fett** gedruckt` nicht als zusammenhängende Wörter.
- Zuerst kommt eine Notiz, die genau so heißt, dann eine mit genau so einem weiteren Namen, dann Teile von Namen, Treffer in Überschriften und im Text. Ein einzelner Buchstabe wird nur in Namen gesucht.
- „Nur auf dieser Seite“ (Strg+F) sucht genau das, was im Feld steht, in der offenen Notiz und in allem, was sie einbettet, und führt zur Stelle in der Seite. Die Suche des Browsers kann das nicht, weil nur gezeichnet ist, was auf dem Bildschirm steht; ein zweites Strg+F im Feld öffnet sie trotzdem. Die Suche endet, wenn eine andere Notiz geöffnet wird.
- Fehlen Texte auf diesem Gerät, steht sofort da, was es selbst findet: in seinen Texten und in Namen, Ordnern, weiteren Namen und Tags aller Notizen. Nach 150 ms ohne Tippen fragt es den Server und setzt beides zu einer Liste zusammen, in derselben Reihenfolge wie auf einem Gerät mit allen Notizen. Für eine Notiz, deren Text hier ist, gilt das Gerät, denn es kennt auch, was noch nicht gesendet ist. Ein einzelner Buchstabe braucht den Server nicht.
- Ohne Verbindung sagt die Liste: „Ohne Verbindung: Im Text durchsucht sind nur die X von Y Notizen auf diesem Gerät.“ Sie sagt auch, wenn der Server nicht antwortet oder selbst noch nicht alles gelesen hat. Kommt etwas Neues dazu, fragt eine offene Suche höchstens alle 3 Sekunden noch einmal.
- „Nur auf dieser Seite“ fragt nie den Server. Fehlt der Text einer eingebetteten Notiz, sagt die Liste, wie viele das sind.
- Die Stelle wird 5 Sekunden lang hervorgehoben. Das ist nur Anzeige und ändert die Notiz nie.

**Tags.** Ein Tag ist `#` und danach alles bis zu einem Leerzeichen oder Satzzeichen; `/`, `-` und `_` gehören dazu, und mindestens ein Zeichen darf keine Ziffer sein. Davor steht ein Leerzeichen oder nichts. In Code, Formeln, Adressen und dem Text eines Links ist es keiner. Dazu kommen `tags` und `tag` im Kopfbereich, als Liste oder in einer Zeile. Groß und klein ist gleich, `#Tee` findet auch `#Tee/Grün`. Was gezählt wird, ist genau das, was der Editor als Tag zeigt: Beides liest dieselbe Grammatik. Tags umbenennen geht nicht, Tags aus eingebetteten Notizen zählen nur für diese. Ausnahme gegenüber Obsidian: `%%Kommentare%%` kennt Vault noch nicht und zählt Tags darin mit.

**Schnellöffner.** Strg+O oder die Lupe: ein paar Buchstaben eines Namens oder weiteren Namens, auch mit Lücken, solange sie Wortanfänge treffen. Ohne Eingabe stehen dort die zuletzt geöffneten; der Browser merkt sich dafür nur ihre Nummern (`localStorage`). Von hier aus lässt sich auch in allen Texten suchen, ein Anhang öffnen und eine Notiz anlegen (Umschalt+Enter).

**Vorschläge.** Beim Tippen von `[[` stehen Notizen (auch mit ihrem weiteren Namen) und Anhänge zur Wahl, nach `[[Notiz#` deren Überschriften, nach `[[Notiz#^` markierte Absätze, nach `#` die vorhandenen Tags, nach `/` am Zeilenanfang oder hinter einem Leerzeichen, was sich einfügen lässt. In Code, Formeln und für `#` und `/` auch im Kopfbereich bleibt es still. Enter, Tab oder ein Tipp übernimmt, Esc schließt, und ohne Auswahl bleibt der Text, wie er getippt ist. Die Reihenfolge ist die des Schnellöffners. Überschriften und Absätze einer Notiz, deren Text nicht hier ist, holt das Gerät erst; ohne Verbindung gibt es dafür keine Vorschläge.

- Geschrieben wird der kürzeste Link, der eindeutig zu dieser Notiz führt, nach derselben Regel, nach der Links gefunden werden. In Tabellen steht vor dem zweiten Namen `\|`. Ist der Link schon geschlossen, wird nur der Name ersetzt.
- Gibt es eine Überschrift mehrmals, steht im Link auch die darüber: `[[Notiz#Oben#Kurz]]`.
- Ein Tag, den es noch nicht gibt, steht selbst oben in der Liste. So macht Enter nie versehentlich einen anderen daraus.
- Tabellen, Kästen, Code und Linien kommen in die Zeile, wenn sie leer ist, sonst darunter. Eine Zeile wird nie zerteilt.

**Formatieren.** Am Touchscreen steht eine Leiste über der Tastatur, solange die Schreibmarke in einer Notiz steht, am PC nur, wenn sie mit „Formatieren“ eingeschaltet wurde (`localStorage`). Das Blatt für Embeds steht auf ihr. Fett und Ähnliches gilt für die Auswahl oder das Wort an der Schreibmarke, Zeile für Zeile und ohne Listenpunkt und `>`; noch einmal gedrückt nimmt es die Zeichen weg. Am Ende eines fetten Wortes führt der Knopf hinaus, damit es normal weitergeht. Tab rückt Listen mit einem Tabulator ein, wie Obsidian, und springt in Tabellen zur nächsten Zelle.

**Vorlagen.** Jede Notiz in einem Ordner namens `Vorlagen`, `Vorlage`, `Templates` oder `Template` ist eine. Ersetzt werden `{{title}}`, `{{date}}` (TT.MM.JJJJ), `{{time}}` und beide mit eigenem Format wie `{{date:dddd, D. MMMM YYYY}}`; alles andere bleibt stehen. Eigenschaften der Vorlage kommen in den Kopfbereich der Notiz. Welche es dort schon gibt, bleiben, wie sie sind, auch Listen. Ist nur ein Abschnitt der Notiz offen, kommt nur der Text, und die Website sagt es. Liegt der Text der Vorlage nicht auf diesem Gerät, holt es ihn zuerst; die Stelle bleibt dabei die, an der die Schreibmarke stand.

**Auswahl als neue Notiz.** Strg+Umschalt+X oder der Knopf in der Leiste legt eine Notiz mit dem markierten Text an, vorgeschlagen im selben Ordner. Ganze Zeilen werden durch `![[Name]]` ersetzt, ein Stück einer Zeile oder eingerückte Punkte durch `[[Name]]`. Zuerst entsteht die neue Notiz, dann verschwindet der Text an der alten Stelle; bricht etwas ab, steht er doppelt da, nie nirgends. Das geht auch ohne Verbindung. Rückgängig bringt den Text zurück, die neue Notiz bleibt. Links im Text auf eine Überschrift, die zurückbleibt, bekommen den Namen der alten Notiz; Links aus anderen Notizen auf eine Überschrift, die mitgeht, zeigen danach ins Leere.

**Eigenschaften.** Der Kopfbereich (YAML) steht als Felder über der Notiz. Der Text bleibt, was zählt: Jede Eingabe ändert sofort genau ihren Wert darin, Kommentare, Reihenfolge und Schreibweise des Übrigen bleiben. Was andere gleichzeitig schreiben, erscheint in den Feldern, ohne dass jemand aus seinem Feld fällt.

- Arten: Text, Liste, Zahl, Häkchen, Datum, Datum mit Uhrzeit. Sie ergibt sich aus dem Wert, bei einem leeren aus dem, was auf diesem Gerät gewählt wurde (`localStorage`), sonst aus den anderen Notizen. Die Artenliste von Obsidian (`.obsidian/types.json`) liest Vault nicht. `tags`, `aliases` und Ähnliches sind immer Listen.
- Eine andere Art gibt es nur, wenn der Wert dabei erhalten bleibt; aus „fertig“ wird keine Zahl.
- Verschachteltes zeigt Vault nur an. Lässt sich der Kopfbereich nicht lesen, steht dort sein Text. „Alles als Text bearbeiten“ zeigt ihn jederzeit.
- Vorgeschlagen werden Namen und Werte aus anderen Notizen, nach `[[` Notizen. Links in Eigenschaften zählen wie alle anderen.
- Auf der Seite sind die Felder offen, bis jemand sie zuklappt (`localStorage`), in Embeds zu. Eine Notiz öffnet sich mit der Schreibmarke unter dem Kopfbereich.

**Bases.** Eine Base zeigt Notizen und Anhänge als Tabelle oder Karten, beschrieben wie in Obsidian: als Datei `.base`, eingebettet mit `![[Name.base]]` oder `![[Name.base#Ansicht]]`, oder als Codeblock `base` in einer Notiz. Ausgerechnet wird sie auf dem Gerät, also auch ohne Verbindung, und sie folgt jeder Änderung.

- Verstanden werden `filters` (`and`, `or`, `not`), `formulas`, `properties` (`displayName`) und je Ansicht `type` (`table`, `cards`), `name`, `filters`, `order`, `sort`, `groupBy`, `limit`, `columnSize`, `image`, `imageFit`, `imageAspectRatio` und `cardSize`. Unbekannte Schlüssel stören nicht und bleiben stehen.
- `this` ist die Notiz, in der die Base steht, bei einer offenen `.base` sie selbst.
- **Lieber nichts als etwas Falsches:** Versteht Vault einen Filter nicht, zeigt die Ansicht keine Notizen und sagt, woran es liegt. Unbekannte Ansichten erscheinen als Tabelle, unbekannte Spalten fehlen, beides mit Hinweis. Ist die Beschreibung gerade nicht lesbar, bleibt beim Schreiben die letzte lesbare stehen.
- Leeres steht beim Sortieren immer am Ende. Gezeichnet werden zuerst 100 Einträge, der Rest auf Knopfdruck.
- Geändert wird eine Base als Text („Bearbeiten“), mit der Tabelle darunter. In der Tabelle selbst lässt sich nichts ändern; ein Klick führt zur Notiz.
- Links und Tags in einer `.base` zählen nicht. Beim Umbenennen einer Notiz oder eines Ordners passt Vault Filter nicht an.
- „Erstellt“ und „Geändert“ kommen vom Server, dazu eigene Änderungen, die er noch nicht hat. Wann ein Anhang entstand, weiß Vault nicht.

**Allererster Start.** Ohne Verbindung gibt es noch keinen Vault, also auch keine neuen Notizen. Die Website sagt das.

**Dateien der Website.** Der Service Worker legt jede Fassung in einen eigenen Zwischenspeicher und prüft jede Datei gegen ihre Prüfsumme. Beim Öffnen erscheint zuerst die gespeicherte Fassung, auch ohne Verbindung. Gibt es eine neue, lädt die Seite sich gleich noch einmal, wenn noch niemand etwas berührt hat, sonst erscheint oben „Neue Fassung laden“ (`update.ts`). Danach gesucht wird bei jedem Öffnen und immer, wenn die Verbindung wieder da ist. Eine Fassung gilt immer ganz, nie halb. Was unter `/assets/` liegt, trägt eine Prüfsumme im Namen und wird aus der vorigen Fassung übernommen, statt es neu zu laden. Der Server beantwortet fehlende Dateien mit 404, nicht mit der Startseite.

**Ohne HTTPS** (Handy im WLAN) gibt es weder Service Worker noch `crypto.randomUUID` und Web Locks. Alles muss ohne sie gehen; nur neu laden lässt sich die Seite dann offline nicht.

## Anhänge

Anhänge sind alle Dateien im Ordner außer Notizen, versteckten Dateien, Punktordnern, Verknüpfungen und Zwischendateien anderer Programme (`~$…`, `.tmp`, `.part` und Ähnliches).

- **Der Ordner hat die einzige Kopie.** Die Datenbank kennt keine Anhänge; eine Sicherung braucht deshalb Datenbank *und* Ordner. Vault legt nur neue Anhänge an. Es ändert, ersetzt, verschiebt und löscht nie einen.
- Der Server führt die Liste im Speicher: Pfad, Version (`v`, aus Größe und Änderungszeit), Größe und bei Bildern Breite und Höhe. Sie entsteht beim Durchsehen des Ordners.
- Ein Link meint einen Anhang nach derselben Regel wie eine Notiz. Notizen gehen vor.
- Neue Anhänge kommen in den Ordner, der in `.obsidian/app.json` steht (`attachmentFolderPath`), sonst nach `Anhänge`. Beginnt er mit `./`, liegt er neben der Notiz.
- Ein neuer Name ist im ganzen Vault eindeutig, sonst könnte ein kurzer Link die falsche Datei meinen. Ist er vergeben, bekommt die Datei den Zusatz ` 1`. Liegt unter dem Namen schon derselbe Inhalt, gilt diese Datei; so schadet es nicht, wenn etwas zweimal gesendet wird.

`GET /api/v1/vaults/{vault}/files/{Pfad}` liefert den Inhalt, auch Teile (`Range`).

`PUT /api/v1/vaults/{vault}/uploads/{id}?path=&size=&at=` nimmt ein Stück ab der Stelle `at`, höchstens 4 MiB, zusammen höchstens 100 MiB. `id` ist eine UUID, die das Gerät wählt. Antwort ist `{"have":n}` (dort geht es weiter, auch wenn `at` nicht passte) oder, wenn alles da ist, der Eintrag der Liste, vielleicht mit anderem Pfad. Stücke liegen in `<notes>/.vault/uploads` und werden nach 7 Tagen ohne Fortschritt weggeräumt. Die Datei erscheint erst vollständig unter ihrem Namen.

Auf dem Gerät gehört zu jeder Datenbank mit Notizen eine zweite, `files-…`: `kept {path, v, blob, at}` (Inhalte), `waiting` (noch nicht auf dem Server) und `meta` (Liste und Ordner, für die Arbeit ohne Netz).

- **Einfügen:** Der Anhang wird zuerst auf dem Gerät gespeichert, dann der Link in die Notiz geschrieben, dann in Stücken gesendet. Reißt die Verbindung ab, geht es dort weiter. Vergibt der Server einen anderen Namen, ändert das Gerät genau den Link, den es für diese Datei geschrieben hat. Solange etwas wartet, sagt es die Anzeige; beim Abmelden warnt die Website.
- Was aus der Zwischenablage kommt oder nur `image` heißt, bekommt einen Namen wie in Obsidian: `Pasted image 20260102030405.png`. Enthält die Zwischenablage auch Text, wird nur der Text eingefügt.
- **Ansehen:** Was angesehen wurde, bleibt auf dem Gerät, zusammen bis 500 MB; darüber geht das zuerst, was am längsten da ist. Mit „Alle auf diesem Gerät behalten“ (Fenster „Stand“, normalerweise aus) holt das Gerät alles und räumt nichts weg.
- **Notizen gehen vor:** Hat das Gerät keinen Platz mehr für sie, löscht es alle geholten Anhänge und schaltet „Alle behalten“ ab. Was noch nicht auf dem Server ist, bleibt.
- Ein Bild bekommt seinen Platz, bevor es geladen ist, damit der Text nicht springt.

## Markdown-Ordner

Eine Schleife, alle 2 Sekunden: offene Schreibvorgänge klären, lesen, schreiben. Kein Dateiwächter, weil Änderungen aus Windows im Docker-Container keinen auslösen würden. Beim Beenden folgt ein letzter Durchlauf, der nur noch klärt und schreibt: So kurz nach dem vorigen lässt sich nicht sagen, ob eine Datei wirklich verschwunden oder fertig ist. Dauert ein Durchlauf länger als 2 Sekunden, ruht der Ordner danach ebenso lange, höchstens aber 10 Sekunden: Nach dem Lesen aller Dateien wartet sonst eine Änderung von außen noch einmal so lange.

Scheitert etwas an einer Datei (gesperrt, kein Recht, ungültig), wird nur diese Notiz übersprungen, als Problem gemeldet und im nächsten Durchlauf erneut versucht.

**Klären.** Temporäre Dateien liegen in `<notes>/.vault/tmp/<Notiz-ID>`. Ein begonnener Schreibvorgang wird vor allem anderen entschieden: Ist die temporäre Datei noch da oder liegt am Ziel noch genau der bekannte alte Stand (bei einer neuen Notiz: nichts), fand das Umbenennen nicht statt: `abort_write`, erst danach löschen. Sonst fand es statt: `end_write`. (Andersherum sähe ein Absturz nach dem Löschen wie ein gelungener Schreibvorgang aus, und die Änderung ginge verloren.) Übrige temporäre Dateien werden gelöscht, außer den aufgehobenen (siehe Schreiben). Erst danach wird die Datei mit dem bekannten Stand verglichen.

**Lesen.** Größe und Änderungszeit jeder `.md`-Datei mit dem letzten Durchlauf vergleichen; beim Start und einmal pro Stunde den Inhalt aller Dateien. Gefragt wird die Datei selbst, denn die Ordnerliste zeigt unter Windows den Stand vom letzten Schließen. Stellt sich erst beim Schreiben heraus, dass der Inhalt anders ist, liest der nächste Durchlauf die Datei. Eine Datei wird erst übernommen, wenn sie zwei Durchläufe lang gleich blieb; beim ersten Einlesen in eine leere Datenbank sofort. Kennt die Datenbank den Inhalt schon und war die Datei beim Lesen seit mehr als 10 Sekunden nicht mehr geändert, liest der nächste Durchlauf sie nicht noch einmal: Eine Änderung danach hat sicher eine andere Zeit. Bei jüngeren Dateien wäre das nicht sicher, manche Laufwerke zählen in Schritten von 2 Sekunden.

Neue Dateien nimmt die Datenbank in Gruppen auf, bis zu 64 oder etwa 1 MB Text in einer Transaktion. Scheitert eine Datei, betrifft das nur sie. Bricht der Server mittendrin ab, fehlt die ganze Gruppe, an den Dateien ist nichts geändert, und der nächste Start holt sie nach.

- Neu: Notiz anlegen, außer die Datei gehörte schon zu einer Notiz und ist nur umgezogen. Dann bleibt die ID. Erkannt wird das zuerst an der Datei selbst: Dateinummer und Erstellungszeit, die sich der Server zwischen den Durchläufen merkt. So darf der Text sich gleichzeitig ändern. Hilft das nicht (Server war aus, Datei wurde kopiert), zählt der gleiche Inhalt wie bei einer verschwundenen Notiz: Von mehreren gehören die mit gleichem Dateinamen zusammen, und bleibt danach auf jeder Seite eine übrig, auch diese. Leere Dateien werden nie am Inhalt erkannt. Zuletzt zählt ein ähnlicher Inhalt (mehr als die Hälfte der Wörter gleich), wenn das auf beiden Seiten eindeutig ist und auf keiner mehr als 10 übrig sind: Viele Programme speichern, indem sie die Datei ersetzen, und wurde sie im selben Durchlauf auch umbenannt, ist sonst nichts mehr gleich. Tauschen mehrere Notizen in einem Durchlauf ihre Namen (`1`→`2`, `2`→`3`), bleiben die IDs an den Pfaden; Text geht dabei nicht verloren. Links in anderen Notizen bleiben dabei, wie sie sind. Ebenso, wenn sich nur die Schreibweise des Pfads geändert hat. Wurde die Notiz auch in der App umbenannt, gilt der Name aus der App.
- Neu, aber der Pfad gehört schon einer Notiz ohne Datei an dieser Stelle: Hat sie gar keine Datei und denselben Text, ist es ihre. Sonst behält die Datei den Namen, und die andere Notiz bekommt den Zusatz ` 2`. Hat die andere Notiz dort eine eigene Datei (`a.md` und `A.md` unter Linux), wird die zweite nicht eingelesen und als Problem gemeldet.
- Geändert: Der Server nimmt den Stand, der zuletzt im Ordner lag (`disk_state`), ändert ihn wie ein weiteres Gerät zum Dateiinhalt und führt das mit dem aktuellen Stand zusammen.
- Verschwunden, zwei Durchläufe lang: Notiz löschen. Wurde sie seit dem letzten Schreiben geändert, wird stattdessen die Datei zurückgeschrieben; das entscheidet die Datenbank in der Transaktion.
- Verschwunden ist eine Datei nur, wenn ihr Ordner fehlerfrei gelesen wurde oder nachweislich fehlt. Unlesbare und ungültige Dateien gelten als vorhanden. Verknüpfungen auch. Solange eine neue Datei noch nicht übernommen oder nicht lesbar ist, wird nichts gelöscht; eine neue Datei, die keine Notiz sein kann, hält nichts auf.
- Mehr als 10 verschwundene Dateien innerhalb von 10 Minuten: keine weitere Notiz löschen, Dateien zurückschreiben, Hinweis zeigen.

**Schreiben.**

1. Hat sich der Pfad geändert: die alte Datei direkt auf den neuen Namen umbenennen, dann `file_at`. Das Ziel muss frei sein; dieselbe Datei in anderer Schreibweise gilt als frei. Liegt dort die Datei einer anderen Notiz, die selbst noch umzieht, wird gewartet; warten Notizen im Kreis aufeinander (sie haben ihre Namen getauscht), weicht die Datei von einer für ein, zwei Durchläufe auf einen freien Namen aus; die Notiz behält ihren Pfad. Ebenso wird gewartet, wenn dort nach der Datenbank eine Datei liegen müsste und keine da ist: Dann wurde der Server mitten in einem Umzug beendet, und die Datei findet sich in den nächsten Durchläufen. Liegt dort eine fremde Datei, bekommt die Notiz einen freien Pfad (`occupied`). Es gibt nie einen Moment mit zwei Dateien. Bricht der Server dazwischen ab, liegt am alten Pfad nichts und am Pfad der Notiz eine Datei: `file_at` nachholen.
2. Ist die Notiz gelöscht: Datei aufheben (siehe unten) und löschen, falls ihr Hash der bekannte ist, dann `forget_file`. Sonst wird sie als geändert eingelesen, und die Notiz lebt wieder auf.
3. Neuer Inhalt: `next_write` liefert ihn. In die temporäre Datei schreiben und auf die Platte zwingen.
4. `keep` (siehe unten), dann hält `begin_write` Hash und Stand in der Datenbank fest.
5. Prüfen, dass die Zieldatei noch den bekannten Hash hat (oder fehlt, wenn die Notiz noch keine Datei hat). Sonst `abort_write`; der nächste Durchlauf löscht die temporäre Datei und liest die Zieldatei ein. Liegt dort etwas, das keine Notiz ist: `occupied`, die Notiz bekommt einen freien Pfad.
6. Die alte Datei aufheben, dann die temporäre auf den Zielnamen umbenennen, unter Linux beide Ordner auf die Platte zwingen, dann `end_write`. Unter Windows übernimmt die neue Datei vorher die Erstellungszeit der alten.

**Aufheben.** Ein Programm, das die alte Datei noch offen hat, schreibt in sie weiter, auch wenn an ihrer Stelle längst eine neue liegt. Deshalb bekommt sie vor dem Ersetzen oder Löschen einen zweiten Namen (harter Link) in `.vault/tmp`; einen Moment ohne Datei gibt es dabei nicht. Vorher merkt sich die Datenbank ihn mit Hash und Stand der Datei (`keep`), deshalb übersteht er auch einen Neustart. Eine Stunde lang schaut jeder Durchlauf nach: Ändert sich ihr Inhalt und bleibt zwei Durchläufe gleich, spätestens aber nach einer Minute, wird er mit `late` übernommen, als Änderung an dem Stand, der zu ihr gehörte, und die Stunde beginnt neu. Ist die Notiz inzwischen endgültig gelöscht, wird daraus eine neue. Aufgegeben (`release`) wird eine Datei nur, wenn alles darin bekannt ist. Werden die Stände zusammen größer als 50 MB, fallen zuerst die weg, die am kürzesten die Datei ihrer Notiz waren: Die vielen Zwischenstände beim Tippen hat kaum ein Programm geöffnet. Wurde die Datei doch nicht ersetzt, liegt also noch immer am Pfad der Notiz, wird sie ebenfalls aufgegeben. Taucht sie dagegen unter einem neuen Namen auf, hat jemand sie genau beim Ersetzen umbenannt: Dann wird die eigene neue Datei entfernt, und die umbenannte ist wieder die der Notiz (`still_there`). Kann das Dateisystem keine harten Links, geht es ohne.

**Schutz.** `<notes>/.vault/id` enthält die Kennung des Vaults und ist eine gewöhnliche Datei; eine Verknüpfung an dieser Stelle wird beim ersten Start ersetzt, nie beschrieben. Beim Start, bevor der Server Verbindungen annimmt: Ist die Datenbank leer und war sie es immer, wird die Datei geschrieben, bevor die erste Notiz eingelesen wird. In jedem Durchlauf: Fehlt sie oder ist sie fremd (Laufwerk nicht verbunden, falscher Ordner), ruht der Ordner-Abgleich mit Hinweis.

## Sicherheit

Mit `--origin` gilt zusätzlich [anmeldung.md](anmeldung.md). Ohne:

- Der Server lauscht auf `127.0.0.1`, und `Host` muss `localhost`, `127.0.0.1` oder `[::1]` sein.
- Mit `--demo` lauscht er im ganzen WLAN, und `Host` darf auch eine andere IP-Adresse sein. Dann benutzt er nur seinen eigenen Ordner mit Beispielnotizen; `--notes` ist dabei verboten, und eine Datenbank mit eigenen Notizen öffnet er nicht.
- Mit `--container` lauscht er auf allen Adressen des Containers, `Host` bleibt streng. Das steht nur im Dockerfile; die Compose-Datei veröffentlicht den Port nur auf `127.0.0.1`.
- Anfragen, die ein anderes Programm weitergereicht hat, lehnt er ab.

Immer:

- Beim WebSocket muss `Origin` zu `Host` passen und darf nicht fehlen. Sonst könnte jede fremde Website im selben Browser mitlesen.
- Jede Antwort trägt `Cross-Origin-Resource-Policy: same-origin` und `X-Content-Type-Options: nosniff`. Sonst könnte eine fremde Website eine Fassung aus dem Verlauf als Skript laden und so lesen, was darin steht.
- Kein Vite-Proxy zum Server: Er würde die Notizen ins WLAN tragen. Die Website kommt immer vom Rust-Server.
- `Content-Security-Policy: default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. CodeMirror fügt seine Stile zur Laufzeit ein, Skripte bleiben auf `'self'` beschränkt. `blob:` sind Bilder, die schon auf dem Gerät liegen. Bilder aus dem Internet lädt die Website nicht: Wer sie bereitstellt, sähe sonst, wer wann welche Notiz liest.
- Ein Anhang kann alles enthalten, auch eine Webseite mit Skripten. Deshalb kommt er immer mit `Content-Disposition: attachment` und einer eigenen `Content-Security-Policy` (`default-src 'none'; sandbox`); er läuft nie als Seite von Vault. SVG zeigt die Website nur als `<img>`, darin laufen keine Skripte. PDFs zeichnet pdf.js ohne WebAssembly und ohne die Skripte im PDF.
- Hochladen darf nur die eigene Website (`Origin` muss zu `Host` passen). Mit Anmeldung prüft der Server nach jedem Stück noch einmal, ob das Gerät noch angemeldet ist.
- Stände ändern und den Vault zurücksetzen darf ebenso nur die eigene Website, und mit Anmeldung prüft der Server im selben Schritt, in dem er es ausführt, ob das Gerät noch angemeldet ist. Eine Anfrage, die noch auf den Datenbank-Thread wartet, wird sonst nicht mehr ausgeführt.
- Notizinhalte, Titel, Pfade, Suchwörter, E-Mail-Adressen und Gerätenamen stehen nie in der Ausgabe des Servers.

## Starten

`vault-server --state <Ordner> --web <Ordner> [--port <n>] [--origin <Adresse>] [--vaults <Ordner>] (--notes <Ordner> [--container] | --demo)`

In `--vaults` liegen die Ordner weiterer Vaults, sonst in `<state>/vaults`. Es geht nur zusammen mit `--notes`.

Mit `--demo` liegen Datenbank und Notizen in `<state>/demo/` und nirgends sonst; die Notizen werden beim ersten Mal aus `web/demo` angelegt (im Programm enthalten). Kommt mit einer neueren Fassung ein Beispiel dazu, wird es einmal nachgereicht. So zeigt `--demo` nie eigene Notizen, auch wenn derselbe `--state` vorher mit `--notes` benutzt wurde. Standard-Port ist 8080, Port 0 wählt einen freien. Wenn der Server bereit ist, schreibt er `Vault: http://127.0.0.1:<port>` in die Ausgabe, mit `--origin` danach `Einrichtungscode: <Code>` (nur solange nötig) und als Letztes `Anmeldung: <Adresse>`. Strg+C, SIGTERM und unter Windows das Schließen des Fensters beenden ihn sauber.

`Start.cmd` baut alles und startet entweder die Beispielnotizen (`--demo`, Port 8420) oder eine Kopie eines daraufgezogenen Ordners (nur `127.0.0.1`, Port 8421). Zwei Ports, weil der Browser die Notizen je Adresse getrennt aufbewahrt. Die Daten liegen in `daten/`, eine vorhandene Kopie wird nie überschrieben. Neben jeder Kopie steht in `quelle.txt`, von welchem Ordner sie ist; ein anderer Ordner mit demselben Namen bekommt den Zusatz ` 2`. Der Ordnername darf jedes Zeichen enthalten: `start.mjs` liest ihn aus der ganzen Befehlszeile von Windows, nicht aus dem Parameter, und `Start.cmd` endet immer mit `exit`, damit Windows nie einen Teil des Namens als Befehl ausführt.

`Anmeldung testen.cmd` startet Beispielnotizen mit Anmeldung (nur dieser PC, `http://localhost:8422`, Daten in `daten/anmeldung`) und öffnet beim ersten Mal gleich die Einrichtung.

`compose.yaml` veröffentlicht nur `127.0.0.1:8421`. Der Notizordner (`VAULT_NOTES`) und der Ordner für weitere Vaults (`VAULT_VAULTS`, sonst `daten/vaults`) werden eingebunden, die Datenbanken liegen in einem Volume.

## Tests

Tests der Website laufen gegen den echten Server mit der gebauten Website. Jeder Test startet einen eigenen Server mit eigenem Temp-Ordner und Port 0. Mit `VAULT_IMAGE` laufen die Gesamttests gegen das Docker-Image, mit `VAULT_TESTDATA` zusätzlich gegen eine Kopie eines echten Notizordners. Die Notizen für den Großtest legt der Test selbst an, nicht die Website.

Für Geräte mit einem Teil der Notizen (`lean*.spec.ts`): `SEEDS=4,5,6` gibt dem Zufallstest andere Startwerte, `VAULT_OLD_WEB` ist der Ordner einer Website von früher (gebaut mit `npx vite build --mode test`), die sich mit der neuen einen Browser teilt, `VAULT_LARGE` ein großer Vault aus `web/tests/load/make-vault.mjs`, mit dem ein gebremstes Handy bestimmte Zeiten einhalten muss (dazu `VAULT_SERVER=../target/release/vault-server`). Wie lange etwas dauert, misst `web/tests/load/measure.mjs`.

## Bewusst nicht dabei

Vaults löschen, ihre Farbe wählen, Notizen von einem in einen anderen verschieben, Mitglieder je Vault, Anhänge umbenennen, verschieben oder löschen (das geht im Ordner), Ton und Video abspielen, Bilder aus dem Internet zeigen, PDFs mitten in der Notiz (ein Eintrag öffnet sie), `.canvas`, bei Bases: Zusammenfassungen, Kalender, Karte und Kanban, Ändern in der Tabelle und Einstellen ohne Text, Gliederung, Tags umbenennen, Suchen und Ersetzen, Suche nach Eigenschaften, neue Marken für Absätze (`^abc`), Zusammenführen zweier Notizen, Tagesnotiz, Befehlspalette, Anpassen von Links beim Umbenennen einer Überschrift, Mermaid, Fußnoten, Spalten nebeneinander, Einklappen, Umbenennen und Löschen ohne Netz, Hinweise auf gleichzeitig geänderte Stellen, Ausdünnen des Verlaufs, Zurücksetzen von Anhängen, Stände von selbst in festen Abständen, eine andere Frist für den Papierkorb, Zurückspielen einer alten Datenbank. Einzelne Notizen aus einem Stand zurückholen, im Papierkorb lesen, wer was geschrieben hat direkt in der Notiz zeigen.
