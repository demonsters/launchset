// @ts-check
import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";

// Hosted on GitHub Pages (project site): https://demonsters.github.io/launchset/
const site = "https://demonsters.github.io";
const base = "/launchset";

/**
 * The pages link to each other with root-relative links (`/guides/previews/`). On a project
 * site they live under `base`, so prefix those links at build time.
 */
function prefixBase() {
  const walk = (node) => {
    if ((node.type === "link" || node.type === "definition") && typeof node.url === "string") {
      if (
        node.url.startsWith("/") &&
        !node.url.startsWith("//") &&
        !node.url.startsWith(`${base}/`)
      ) {
        node.url = `${base}${node.url}`;
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  return (tree) => walk(tree);
}

export default defineConfig({
  site,
  base,
  markdown: { remarkPlugins: [prefixBase] },
  integrations: [
    starlight({
      title: "launchset",
      logo: {
        light: "./src/assets/logo-mark-light.svg",
        dark: "./src/assets/logo-mark-dark.svg",
      },
      description:
        "Changesets-style releases for repos where one version drives many targets: Docker images, Android, iOS and web apps.",
      customCss: [
        "@fontsource-variable/saira/wdth.css",
        "@fontsource-variable/atkinson-hyperlegible-next/wght.css",
        "@fontsource-variable/atkinson-hyperlegible-next/wght-italic.css",
        "@fontsource-variable/atkinson-hyperlegible-mono/wght.css",
        "./src/styles/theme.css",
      ],
      // The homepage hero, and a header with the main sections: see src/components/.
      components: {
        Hero: "./src/components/Hero.astro",
        Header: "./src/components/Header.astro",
      },
      // A frame of the homepage hero, for link previews (1200×630).
      head: [
        { tag: "meta", attrs: { property: "og:image", content: `${site}${base}/og.png` } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        {
          tag: "meta",
          attrs: { property: "og:image:alt", content: "launchset: One version. Every app." },
        },
        { tag: "meta", attrs: { name: "twitter:image", content: `${site}${base}/og.png` } },
      ],
      social: [
        { icon: "github", label: "GitHub", href: "https://github.com/demonsters/launchset" },
      ],
      sidebar: [
        { label: "Start here", items: ["getting-started", "concepts", "changesets", "comparison"] },
        {
          label: "Set up",
          items: ["github-app", "guides/migrating", "guides/with-changesets"],
        },
        {
          label: "GitLab",
          items: ["gitlab/getting-started", "gitlab/token", "gitlab/previews", "gitlab/reference"],
        },
        {
          label: "Targets",
          items: [
            "targets",
            "targets/docker",
            "targets/web",
            "targets/android",
            "targets/ios",
            "targets/react-native",
            "targets/capacitor",
            "targets/expo",
            "targets/flutter",
            "targets/custom",
          ],
        },
        {
          label: "Guides",
          items: [
            "guides/release-flow",
            "guides/build-numbers",
            "guides/previews",
            "guides/hotfixes",
            "guides/partial-releases",
            "guides/manual-targets",
            "guides/direct-push",
            "guides/bot-prs",
            "guides/recipes",
          ],
        },
        {
          label: "Store pipelines",
          items: [
            "store-pipelines",
            "store-pipelines/apple",
            "store-pipelines/google-play",
            "store-pipelines/amazon-appstore",
          ],
        },
        {
          label: "Reference",
          items: [
            "reference/configuration",
            "reference/cli",
            "reference/action",
            "reference/troubleshooting",
          ],
        },
      ],
    }),
  ],
});
