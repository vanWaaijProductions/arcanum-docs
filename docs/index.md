---
layout: home

hero:
  name: Arcanum
  text: Documentation
  tagline: A Go backend framework + Next.js frontend package, inspired by Odoo's views-describe-everything model.
  actions:
    - theme: brand
      text: Get started
      link: /guide/19-getting-started
    - theme: alt
      text: Architecture overview
      link: /guide/00-architecture
    - theme: alt
      text: View on GitHub
      link: https://github.com/vanWaaijProductions/arcanum

features:
  - title: Config-driven composition
    details: config.json names which modules are active; `arcanum build` generates the wiring and compiles one binary. Nothing is loaded at runtime.
  - title: Models, views, generic admin
    details: Write Go models and declarative admin resource configs; Arcanum derives the schema, the CRUD admin UI, and the API that serves it.
  - title: A first-class frontend package
    details: "@arcanum/frontend ships the admin shell, CMS page rendering and a copy-paste Next.js starter."
---
