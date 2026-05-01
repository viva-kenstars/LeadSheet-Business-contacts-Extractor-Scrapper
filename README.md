# LeadSheet Business Extractor

LeadSheet Business Extractor is a Chrome extension for extracting visible public business records from the active browser tab and exporting them to an Excel-compatible `.xls` file.

## Features

- Extracts business name, address, business type, phone, additional phone, email, and website.
- Supports visible Google Places/Search result pages.
- Optional deep crawl scrolls loaded result rows to capture more visible records.
- Optional Google Places API mode can enrich results with official phone numbers using your own API key.
- Exports records to an Excel-compatible spreadsheet.

## Local Installation

1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select the `biz-scraper-extension` folder.
5. Pin **LeadSheet Business Extractor** to your toolbar.

## Basic Usage

1. Open a page with public business records, such as a Google Places results page.
2. Click the LeadSheet extension icon.
3. Click **Extract Visible Records**.
4. Review the extracted record count and result cards.
5. Click **Download Excel (.xls)** to export.

## Deep Crawl Mode

Enable **Deep crawl loaded results** when you want the extension to scroll the loaded results list and collect more records.

This mode does not click business profiles or external websites. It only reads records that become visible after scrolling.

## Google Places API Mode

Enable **Use official Google Places API for phone numbers** when you need phone numbers from Google’s official Places API.

Requirements:

- A Google Cloud API key.
- **Places API (New)** enabled.
- Billing enabled on the Google Cloud project.

The API key is used only for the current browser session and is not sent anywhere except Google’s official Places API endpoint.

## Chrome Web Store Upload

Upload the generated `leadsheet-business-extractor-chrome-upload.zip` file in the Chrome Web Store developer dashboard.

Suggested permission justification:

> LeadSheet uses `activeTab` and `scripting` only after the user clicks the extension. It reads visible page content from the active tab to extract public business records. The optional Google Places API mode connects only to `https://places.googleapis.com/*` when the user provides their own API key.

## Privacy Summary

- No analytics.
- No background tracking.
- No remote server owned by this extension.
- Page extraction happens locally in the browser.
- API mode sends the search query only to Google Places API.

## Store Assets

Promotional thumbnail:

- `store-assets/thumbnail-440x280.png`
