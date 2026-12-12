import { getHtmlProps } from "@kobalte/solidbase/server";
import { HydrationScript } from "@solidjs/web";
import geistFont from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url";
import type { ParentProps } from "solid-js";
import { FAVICON_DARK, FAVICON_LIGHT, FAVICON_SCRIPT, THEME_INIT_SCRIPT } from "./components/theme";
import { LOCALES } from "./i18n/locales";
import { SITE_NAME } from "./site";

export default function Document(props: ParentProps) {
  const lang = getHtmlProps().lang;
  return (
    <html lang={lang} dir={LOCALES.find((l) => l.lang === lang)?.dir}>
      <head>
        <meta charset="utf-8" />
        {/* The body font is otherwise discovered only after the CSS has parsed, which delays first paint of the hero text. */}
        <link rel="preload" href={geistFont} as="font" type="font/woff2" crossorigin="anonymous" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* Sets <html data-theme> before first paint (no flash). Inline by necessity: the CSP in public/_headers allows 'unsafe-inline' scripts. */}
        <script innerHTML={THEME_INIT_SCRIPT} />
        <meta name="color-scheme" content="light dark" />
        <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" />
        <meta name="theme-color" content="#03152c" media="(prefers-color-scheme: dark)" />
        <link rel="alternate" type="application/rss+xml" title="Solid Blog" href="/rss.xml" />
        <link rel="sitemap" type="application/xml" title="Sitemap" href="/sitemap.xml" />
        {/* No-JS fallback: follows the operating system. The script below then follows the site's own theme. */}
        <link rel="icon" type="image/svg+xml" href={FAVICON_LIGHT} media="(prefers-color-scheme: light)" data-favicon />
        <link rel="icon" type="image/svg+xml" href={FAVICON_DARK} media="(prefers-color-scheme: dark)" data-favicon />
        <script innerHTML={FAVICON_SCRIPT} />
        <meta property="og:site_name" content={SITE_NAME} />
        <meta name="twitter:site" content="@solid_js" />
        <HydrationScript />
      </head>
      <body>
        <div id="app">{props.children}</div>
      </body>
    </html>
  );
}
