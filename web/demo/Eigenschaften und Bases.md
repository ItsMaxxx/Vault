---
Status: zum Ausprobieren
Themen:
  - "[[Koffein]]"
  - Beispiel
Wichtig: 4
Erledigt: false
Bis: 2027-01-15
---
# Eigenschaften und Bases
Oben stehen die **Eigenschaften** dieser Notiz als Felder.

- [ ] Ändere etwas und sieh nach, ob es auf einem anderen Gerät ankommt.
- [ ] Tippe auf den Namen einer Eigenschaft: umbenennen, andere Art, löschen.
- [ ] Füge mit „+ Eigenschaft“ eine neue hinzu. Vorgeschlagen wird, was andere Notizen schon haben.
- [ ] Schreibe in ein Feld `[[` und wähle eine Notiz.

## Eine Base in der Notiz
Eine **Base** ist eine Tabelle aus Notizen. Diese zeigt alle Notizen im Ordner „Getränke“ mit Koffein:

```base
filters:
  and:
    - file.inFolder("Getränke")
    - Koffein > 0
views:
  - type: table
    name: Mit Koffein
    order:
      - file.name
      - Koffein
      - Wertung
    sort:
      - property: Koffein
        direction: DESC
```

Öffne ein Getränk, ändere dort die Wertung und komm zurück: Die Tabelle hat sich geändert.

## Eine Base als eigene Datei
Sie liegt in [[Getränke.base]] und lässt sich einbetten. Hier ist es ihre Ansicht mit Karten:

![[Getränke.base#Karten]]

## Was hierher verlinkt
`this` ist die Notiz, in der die Base steht.

```base
filters: file.hasLink(this.file)
```

[[Links und Lesen|Zurück zu den Links]] · [[Koffein]]
