# Goodreads Amazon Purchases Sorter

[← All scripts](../README.md) · Written with the help of Claude (Anthropic); see the [disclosure](../README.md).

Goodreads can list the books you've bought on Amazon at <https://www.goodreads.com/amazon_purchases>, but only as a grid of covers, 25 at a time, with no way to sort them. This script adds a table above that grid with your whole list in it.

**Features**

- Loads every book in one go: title, author, cover, blurb, average rating, number of ratings and publication year
- Sort by **weighted score**, average rating, popularity (number of ratings), purchase list order, published year, title or author. Click a column header to sort, and click again to reverse.
- **Weighted score** is a Bayesian average: a book's rating is pulled toward the mean of your list until it has plenty of ratings, so a 4.8 from 40 people doesn't outrank a 4.6 from 60,000
- Search across title, author and blurb, filter by minimum average rating or minimum number of ratings, and hide the original cover grid
- **Export CSV** of the current view
- **Export for Obsidian**: a styled Markdown note of the current view (see below)
- Remembers your sort and filters, and keeps loaded data for 12 hours so the table appears instantly when you come back

## Install

1. Install [Violentmonkey](https://violentmonkey.github.io/) in your browser.
2. Open the [raw script](https://raw.githubusercontent.com/imaginitivename/violentmonkey-scripts/main/goodreads/goodreads-amazon-purchases-sorter.user.js); Violentmonkey will offer to install it.
3. Go to <https://www.goodreads.com/amazon_purchases> (signed in) and click **Load all & sort**.

## Obsidian export

**Export for Obsidian** downloads `Goodreads Amazon purchases.md`, a single note containing a table of whatever you're currently looking at, using the same sort and filters. The note isn't sortable inside Obsidian, so set the order you want before exporting and re-export whenever you like.

To get the same look as the web table:

1. Copy [`goodreads-table.css`](goodreads-table.css) into `<your vault>/.obsidian/snippets/` (the **Obsidian CSS** button downloads the same file).
2. Enable it in Obsidian under **Settings → Appearance → CSS snippets**.
3. Put the exported note anywhere in your vault. Its `cssclasses: gr-table` property applies the styling, in both light and dark themes. It looks best in Reading view.

## How it works

The script doesn't open any book pages. The Amazon purchases page loads books in batches of 25 from a Goodreads endpoint, and each batch already includes the hover tooltip for every book, with the title, author, rating, ratings count, year and blurb. The script requests every batch (about one request per 25 books, with a short pause between them) and reads the data from those tooltips.

## Notes and limitations

- **Purchase dates:** Goodreads doesn't show them on this page. "Purchase list order" is the page's own order, which appears to be newest first.
- **Published year** is blank for some books because Goodreads' own tooltip leaves it out.
- **Covers in the Obsidian note** are loaded from Goodreads' image servers, so they need an internet connection.
- **Breakage:** this relies on Goodreads' current page structure and may break if Goodreads changes it.
- **Privacy:** everything runs in your browser. The script only talks to goodreads.com, using your existing sign-in, and stores its cache in your browser's local storage for goodreads.com.
