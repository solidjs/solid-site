import { Link as HeadLink } from "@solidjs/meta";
import { useI18n } from "../../i18n";
import { SITE_TAGLINE, SOLID_2, URLS } from "../../site";
import { Badge } from "../Badge";
import { Button } from "../Button";
import { Container } from "../Container";
import { CopyButton } from "../CopyButton";
import { Icon } from "../Icon";
import { Link } from "../Link";
import { CREATE_COMMAND } from "./data";
import { LiveStats } from "./Stats";
import heroLeft from "./art/hero-left.svg?url";
import heroRight from "./art/hero-right.svg?url";
import styles from "./Hero.module.css";

export function Hero() {
  const { t } = useI18n();
  return (
    <section class={styles.hero} aria-labelledby="home-title">
      {/* The panel art is a CSS background, so the browser finds it only after the stylesheet loads. Preloading puts it in the first round trip (the LCP). */}
      <HeadLink rel="preload" as="image" href={heroLeft} type="image/svg+xml" fetchpriority="high" />
      <HeadLink rel="preload" as="image" href={heroRight} type="image/svg+xml" fetchpriority="high" />
      <div class={styles.panel}>
        <Container size="wide" class={styles.inner}>
          <div class={styles.top}>
            <div class={styles.wordmark} aria-hidden="true">
              <span>solid</span>
            </div>
            <Link href="/blog" class={styles.announce}>
              <Badge tone="brand">New</Badge>
              <span>{t("Solid 2.0 is live. Read the latest")}</span>
              <Icon name="arrow-right" size={14} />
            </Link>
          </div>
          <div class={styles.copy}>
            <h1 id="home-title" class={styles.title}>
              <span>{t("Fine-grained reactivity.")}</span>
              <span>{t("No virtual DOM.")}</span>
              <span class={styles.accent}>{t("Async built in.")}</span>
            </h1>
            <div class={styles.side}>
              <p class={styles.lead}>
                {t(SITE_TAGLINE)} {t("Solid 2.0 adds first-class async, optimistic actions and draft-first stores.")}
              </p>
              <div class={styles.actions}>
                <Button href={URLS.docs} variant="primary" size="lg">Read the docs</Button>
                <Button href={URLS.tutorial} size="lg">Take the tutorial</Button>
              </div>
              <div class={styles.install}>
                <Icon name="code" size={16} class={styles.prompt} />
                <code class={styles.command}>{CREATE_COMMAND}</code>
                <CopyButton text={CREATE_COMMAND} label="Copy create command" />
              </div>
              <p class={styles.note}>
                {t("Solid {version} is the current release.", { version: SOLID_2.version })}
              </p>
            </div>
          </div>
        </Container>
      </div>
      <Container size="wide">
        <LiveStats />
      </Container>
    </section>
  );
}
