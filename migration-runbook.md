# funeralscout.eu → bestattungsscout.de — Migrationsrunbook

Stand: 03.12.2026 — **Schritte 1–3 erledigt. Offen: Schritt 4 (D1/D2) und Schritt 5.**

## Status

| Schritt | Status |
|---|---|
| Cloudways: Domain + SSL für alle vier Namen | ✅ |
| Cloudflare: alte Redirect-Regel deaktiviert, DNS auf Origin, Proxy an, Full (strict) | ✅ |
| WordPress `siteurl` + `home` → bestattungsscout.de | ✅ |
| Marke „FuneralScout" → „BestattungsScout" (Theme, 4 Dateien) | ✅ |
| Inhalte: 21 Ersetzungen in 15 Seiten/Ratgebern | ✅ |
| Rank-Math-Titel auf 26 Seiten | ✅ |
| Rank Math Lokales SEO: Name, Organisation, URL, Logo | ✅ |
| Seitentitel (blogname) | ✅ |
| Caches geleert, Sitemaps neu erzeugt (111 URLs) | ✅ |
| IndexNow: 111 URLs an IndexNow + Bing (beide HTTP 202) | ✅ |
| Wortmarke in `header.php` / `footer.php` (`Funeral<b>Scout</b>`) | ✅ |
| Neues Social-Share-Bild (og:image) 1200×630 | ✅ |
| Logo unter neuem Dateinamen, Schema-Logo umgehängt | ✅ |
| Medien-Titel und Alt-Texte (6 Dateien) | ✅ |
| Absendername der E-Mails: „FuneralScout" → „BestattungsScout" | ✅ |
| Cloudflare Redirect-Regel funeralscout.eu → bestattungsscout.de (D1) | ✅ |
| Cloudways Primary Domain (D2) | ✅ |
| IndexNow: alte und neue URLs gepusht | ✅ |
| **Search Console / Bing Webmaster Adressänderung (D3)** | ⬜ offen — als Einziges |

**Schlussprüfung (03.12.2026):** alle 111 URLs liefern auf
bestattungsscout.de HTTP 200, und alle 111 alten URLs antworten mit 301
auf exakt die passende neue Adresse — pfad- und query-treu, genau ein
Hop, keine Schleife.

**Cloudways zeigt „Cloudflare: Disabled" — das ist richtig so.** Diese
Spalte meint das kostenpflichtige Cloudflare-Add-on von Cloudways, nicht
den eigenen Cloudflare-Account. Beide Domains laufen nachweislich über
Cloudflare (`server: cloudflare`, `cf-ray`), und funeralscout.eu stand
dort schon immer auf „Disabled". Das Add-on **nicht** einschalten: es
würde eine zweite Cloudflare-Ebene über die bestehenden Zonen legen und
mit DNS und Redirect-Regel kollidieren.

**Verifiziert nach der Umstellung:** alle 111 URLs liefern HTTP 200; null
Verweise auf `funeralscout.eu` im ausgelieferten HTML; Memovida-Daten
(Telefon, Bewertung, Standorte) unverändert; Lead-Endpoint erreichbar.

**Nicht geändert, mit Absicht:** das Theme-Verzeichnis heißt weiterhin
`funeralscout`. Es taucht nur in Asset-Pfaden und einer Body-CSS-Klasse auf,
ist für Besucher unsichtbar, und ein Umbenennen würde das aktive Theme
deaktivieren. Kein Nutzen, echtes Risiko.

Das **Favicon** bleibt ebenfalls, wie es ist: ein Kompass ohne Schrift — er
trägt den alten Namen nirgends und passt unverändert zur neuen Marke.

**Bewusst unverändert:** alle E-Mail-Adressen (`info@funeralscout.eu`) und
die MX-/SPF-/DKIM-/DMARC-Einträge der alten Zone. Die Marke im
Alternativnamen des Knowledge Graph steht jetzt auf „FuneralScout", damit
Suchmaschinen die alte und die neue Entität verknüpfen.

## Ausgangslage (geprüft)

- `bestattungsscout.de` ist registriert, liegt auf Cloudflare und
  **301-redirectet heute auf funeralscout.eu** — pfadtreu
  (`/de/friedhofsgebuehren/koeln/` wird korrekt durchgereicht).
- Der Redirect läuft **am Cloudflare-Edge**, nicht im WordPress und nicht
  am Origin: die Antwort trägt ausschließlich Cloudflare-Header, keine
  Origin-Signatur. Es ist also eine Redirect Rule / Page Rule in der Zone
  `bestattungsscout.de`.
- `bestattungsscout.de` erreicht den WordPress-Origin derzeit **gar nicht**.
- WordPress `siteurl` und `home` stehen auf `https://funeralscout.eu`.

## ⚠️ Die Reihenfolge ist nicht verhandelbar

Wird `siteurl`/`home` in WordPress auf `bestattungsscout.de` geändert,
**solange die Cloudflare-Regel noch in die alte Richtung zeigt**, entsteht
eine Endlosschleife:

```
Browser → bestattungsscout.de
        → Cloudflare 301 → funeralscout.eu
        → WordPress 301 → bestattungsscout.de
        → Cloudflare 301 → funeralscout.eu   … ERR_TOO_MANY_REDIRECTS
```

Das legt die **gesamte Seite** lahm, für beide Domains, sofort. Die
Infrastruktur muss zuerst umgestellt werden. Schritt 3 darf erst laufen,
wenn Schritt 1 und 2 verifiziert sind.

---

## Schritt 1 — Cloudways: Domain auf die Anwendung legen

1. Application → **Domain Management** → `bestattungsscout.de` als Domain
   hinzufügen (zusätzlich zu funeralscout.eu, noch nicht als Primary).
2. `www.bestattungsscout.de` ebenfalls hinzufügen.
3. **SSL**: Let's Encrypt für beide neuen Einträge ausstellen.
4. Prüfen, dass der Origin unter der neuen Domain antwortet, bevor es
   weitergeht.

## Schritt 2 — Cloudflare: Redirect umdrehen

**Zone `bestattungsscout.de`:**

1. Die bestehende Redirect Rule / Page Rule (→ funeralscout.eu)
   **deaktivieren**, nicht gleich löschen — als Rollback-Pfad.
2. DNS: Proxy-Eintrag auf den Cloudways-Origin (gleiches Ziel wie
   funeralscout.eu), orange cloud an.

**Zone `funeralscout.eu`:**

3. Neue Redirect Rule anlegen:
   - Wenn: `hostname eq "funeralscout.eu" or hostname eq "www.funeralscout.eu"`
   - Dann: **301 Permanent** nach
     `concat("https://bestattungsscout.de", http.request.uri.path)`
   - **Query-String bewahren** einschalten.
4. Verifizieren, bevor Schritt 3 beginnt:

```bash
curl -sS -o /dev/null -D - https://bestattungsscout.de/de/friedhofsgebuehren/koeln/   # erwartet: 200
curl -sS -o /dev/null -D - https://funeralscout.eu/de/friedhofsgebuehren/koeln/       # erwartet: 301 → bestattungsscout.de/...
```

## Schritt 3 — WordPress (kann ich übernehmen, ~15 Minuten)

Erst wenn Schritt 2 verifiziert ist.

- `siteurl` + `home` → `https://bestattungsscout.de`
- **Genau ein** inhaltlicher Link zu ersetzen: Kontaktseite (ID 24),
  `<a href="https://funeralscout.eu/">funeralscout.eu</a>`.
  Alle übrigen neun Fundstellen in den Inhalten sind
  **E-Mail-Adressen**, keine Links — die ändern sich nur, wenn auch die
  E-Mail migriert wird (siehe unten).
- Theme: `functions.php` enthält sechs Fundstellen, **alle sechs sind
  E-Mail-Adressen oder Mailtexte**. Keine URL-Ersetzung nötig.
- Rank Math: Organization-Schema, Social-Profile, Sitemap-Cache leeren
  und neu erzeugen.
- Breeze: Cache vollständig purgen.
- IndexNow: **neue Schlüsseldatei** unter
  `bestattungsscout.de/<key>.txt` ablegen (der bestehende Schlüssel
  `33f29665…` ist auf die alte Domain ausgestellt und gilt dort nicht),
  anschließend alle URLs einmal pushen.
- Memovida-Profile und Partnerlinks gegenprüfen.

## Schritt 4 — Search Console / Bing Webmaster

- Google Search Console: neue Property anlegen, verifizieren,
  **Adressänderung** einreichen.
- Bing Webmaster Tools: dito — das ist der wichtigere von beiden, weil
  Bing das Grounding für ChatGPT und Copilot liefert.
- Beide Sitemaps neu einreichen.

## Schritt 5 — Beobachten

Die Kennzahl ist **nicht** Google, sondern die täglichen AI-Citations
(zuletzt 39/Tag). Ein Einbruch ist zu erwarten. Erholung über
Bing-Reindexierung, beschleunigt durch IndexNow.

Täglich prüfen:

```bash
curl -sS -o /dev/null -D - https://funeralscout.eu/de/muenchen/   # muss dauerhaft 301 bleiben
```

**funeralscout.eu niemals abschalten.** Die Domain bleibt dauerhaft als
Redirect bestehen — sie ist nach der Umstellung die einzige Brücke zu
allem, was je auf die alte Adresse verlinkt hat.

---

## Offene Entscheidung: Marke und E-Mail

Die Domain ist das eine, der **Markenname** das andere. Das Argument für
den Wechsel war das Misstrauen deutscher Nutzer ab 45 gegenüber
internationalen Namen — dieses Argument trifft den Namen „FuneralScout"
genauso wie die Domain. Eine Seite `bestattungsscout.de`, die im Kopf
weiterhin „FuneralScout" heißt, löst das Problem nur halb.

Betroffen wäre:

- 29 Fundstellen in `functions.php`, je 2 in den drei Templates
- Logo, Titel, Rank-Math-Organization-Schema
- Impressum, AGB, Datenschutz, Über uns
- **Die laufende Memovida-Partnerschaft** — dort ist überall
  „FuneralScout" kommuniziert, inklusive der Lead-Mails
- Die Presse-Pitches (noch nicht versendet — gut)

**E-Mail:** `info@funeralscout.eu` ist die Lead-Weiterleitungsadresse und
steht in jedem bisherigen Kontakt. Empfehlung:
`info@bestattungsscout.de` einrichten, die alte Adresse **dauerhaft**
weiterleiten, und in der Signatur zunächst beide führen.
