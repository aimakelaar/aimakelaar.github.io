# AI Makelaar

Doorlopend bijgewerkt overzicht van het koopaanbod van 18 makelaars in de regio Voorne-Putten / Spijkenisse e.o., gebouwd voor GitHub Pages (`aimakelaar.github.io`).

## Hoe het werkt

```
GitHub Actions (cron, elke 2 uur)
  └─ scripts/scrape.mjs        leest config/sources.json, scrapet alle makelaarssites
       └─ public/data/listings.json   (nieuwe woningen krijgen een firstSeen-datum)
  └─ next build                statische export (out/)
  └─ deploy naar GitHub Pages
```

De site zelf is een statische Next.js-app (Tailwind + DaisyUI) die `data/listings.json` inlaadt en client-side filtert op plaats, straat, prijs, makelaar en status. Woningen die minder dan 7 dagen geleden voor het eerst gezien zijn krijgen een **NIEUW**-badge.

## In gebruik nemen

1. Maak op GitHub een repository **aimakelaar.github.io** (of een gewone repo; voor een projectrepo moet je `basePath` in `next.config.ts` op de reponaam zetten).
2. Push deze code:
   ```bash
   git init && git add -A && git commit -m "AI Makelaar"
   git branch -M main
   git remote add origin git@github.com:<account>/aimakelaar.github.io.git
   git push -u origin main
   ```
3. Zet in de repo-instellingen **Settings → Pages → Source** op **GitHub Actions**.
4. Klaar. De workflow draait bij elke push, elke 2 uur (cron) en handmatig via **Actions → Scrape aanbod & deploy → Run workflow**.

## Lokaal draaien

```bash
npm install
npm run scrape   # haalt het actuele aanbod op → public/data/listings.json
npm run dev      # site op http://localhost:3000
```

> Let op: draai `npm run build` niet terwijl `npm run dev` aanstaat — beide gebruiken de `.next`-map en de build maakt de draaiende dev-server dan kapot (eindeloze spinner). Eerst dev stoppen, of gewoon aan GitHub Actions overlaten.

## Een makelaar toevoegen

Voeg een blok toe aan `config/sources.json`. Kies een parser:

| parser | wanneer |
|---|---|
| `topsite` | Topsite-sites met `figure.object` (bv. Mudde) |
| `topsiteProperty` | Topsite-sites met `a.property` (bv. Xtra, Huysvisie, Lobs, Toussaint) |
| `housenet` | Housenet-sites met `article.objectcontainer` (bv. Honkvast, 365 Wonen) |
| `css` | elke andere server-side gerenderde site; geef zelf selectors op |
| `generic` | fallback: zoekt blokken met een €-prijs en een link |

Voorbeeld met eigen selectors:

```json
{
  "key": "nieuwe-makelaar",
  "name": "Nieuwe Makelaar",
  "website": "https://www.nieuwemakelaar.nl",
  "listUrl": "https://www.nieuwemakelaar.nl/aanbod/koopwoningen",
  "parser": "css",
  "itemSelector": ".woning-kaart",
  "addressSelector": ".adres",
  "citySelector": ".plaats",
  "priceSelector": ".prijs",
  "statusSelector": ".status"
}
```

Test met `npm run scrape` — de scraper volgt paginering automatisch (`?page=`, `?skip=`, `/page/`, `/pagina-`) en meldt per bron hoeveel woningen er gevonden zijn. Een kapotte bron blokkeert de rest niet; op de site staat onderaan per bron of het ophalen gelukt is.

## Let op

- De brokersites zijn extern bezit; parsers kunnen breken als een site een nieuw thema krijgt. De bronnenstatus onderaan de site laat zien welke bron faalt.
- `tvw.nl` → toussaintmakelaardij.nl, `kompas.nl` → kompasmakelaars.nl, `klipenvanwijk.nl` werkte niet (juiste domein: kvwmakelaars.nl).
