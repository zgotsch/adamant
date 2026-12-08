import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

export default defineConfig({
  integrations: [
    starlight({
      title: "ADAMANT",
      titleDelimiter: "//",
      description:
        "Automerge-backed version control, attributed change batches, pluggable storage, and exact visible provenance for application data.",
      favicon: "/favicon.svg",
      logo: {
        dark: "./src/assets/logo-dark.svg",
        light: "./src/assets/logo-light.svg",
        alt: "",
      },
      social: [
        {
          icon: "github",
          label: "Adamant on GitHub",
          href: "https://github.com/zgotsch/adamant",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/zgotsch/adamant/edit/main/docs/",
      },
      customCss: [
        "@fontsource-variable/instrument-sans/wght.css",
        "@fontsource-variable/azeret-mono/wght.css",
        "./src/styles/adamant.css",
      ],
      components: {
        Hero: "./src/components/Hero.astro",
      },
      lastUpdated: true,
      sidebar: [
        {
          label: "Start",
          items: [
            { label: "Overview", link: "/" },
            { label: "Quick start", link: "/getting-started/" },
            { label: "How Adamant works", link: "/concepts/" },
          ],
        },
        {
          label: "Guides",
          items: [
            { label: "Documents and changes", link: "/guides/documents/" },
            { label: "History, branches, and diffs", link: "/guides/history/" },
            { label: "Visible provenance", link: "/guides/provenance/" },
            { label: "Build a storage adapter", link: "/guides/storage/" },
            { label: "Exchange changes", link: "/guides/change-exchange/" },
            { label: "Release preparation", link: "/guides/releases/" },
            {
              label: "Validation boundaries",
              link: "/guides/validation/",
            },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "JavaScript API", link: "/reference/api/" },
            {
              label: "Errors and limits",
              link: "/reference/errors-and-limits/",
            },
            {
              label: "Automerge compatibility",
              link: "/reference/compatibility/",
            },
          ],
        },
      ],
      head: [
        {
          tag: "meta",
          attrs: {
            name: "theme-color",
            content: "#0b0d0e",
            media: "(prefers-color-scheme: dark)",
          },
        },
        {
          tag: "meta",
          attrs: {
            name: "theme-color",
            content: "#f2f0e8",
            media: "(prefers-color-scheme: light)",
          },
        },
      ],
    }),
  ],
});
