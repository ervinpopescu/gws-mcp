---
name: gws-docs
description: Bidirectional Google Docs manager. Create, format, render Markdown into Google Docs, and read/parse Google Docs back into Markdown with accurate headings, tables, bullets, and inline styles.
---

# Google Docs Bidirectional Markdown Skill (`gws-docs`)

## Overview

The `gws-docs` skill provides complete bidirectional workflows between **Markdown** and **Google Docs** via `gws` and the Google Docs API:

1. **Render Markdown to Google Docs.** Converts the syntax below into Google Docs API `batchUpdate` requests.
2. **Read Google Docs as Markdown.** Converts headings, bold, italics, links, nested bullets, and tables. If the response includes tabs, it renders each tab in order.
3. **Rate-limit retries.** Reads and batch updates retry rate-limit errors with linearly increasing delays.

---

## CLI Utility (`gdocs_builder.py`)

Executable script location: `skills/gws-docs/gdocs_builder.py` (or `<skill-path>/gdocs_builder.py`)

### 1. Read & Parse Google Doc to Markdown

```bash
python3 skills/gws-docs/gdocs_builder.py read <DOCUMENT_ID>
```

*Outputs clean Markdown with `# Headings`, `**bold**`, `*italics*`, `[hyperlinks](url)`, `- bullets`, and `| markdown | tables |`.*

### 2. Render Markdown to Google Doc (Full Formatting)

```bash
python3 skills/gws-docs/gdocs_builder.py render <DOCUMENT_ID> /path/to/content.md
```

Or via pipeline stdin:

```bash
cat << 'EOF' | python3 skills/gws-docs/gdocs_builder.py render <DOCUMENT_ID> -
# Document Title
## Document Subtitle
*Scope: ...*

# 1. Section
- **Point 1:** Details
- **Point 2:** Details

| Col 1 | Col 2 |
| --- | --- |
| A | B |
EOF
```

### 3. Create a New Document

```bash
python3 skills/gws-docs/gdocs_builder.py create "Document Title"
```

### 4. Clear a Document

```bash
python3 skills/gws-docs/gdocs_builder.py clear <DOCUMENT_ID>
```

---

## Supported Syntax & Styling Matrix

| Markdown Element | Google Doc Element | Visual Style / Attributes |
| :--- | :--- | :--- |
| `# Title` as the first block | Document `TITLE` | Document title style |
| `## Subtitle` as the second block in the opening text segment | Document `SUBTITLE` | Document subtitle style |
| `*Italic text*` line | Metadata Block | 10pt font, italic, #666666 gray |
| `# Section` | `HEADING_1` | Heading 1 style |
| `## Subsection` | `HEADING_2` | Heading 2 style |
| `### Topic` | `HEADING_3` | Heading 3 style |
| `- **Prefix:** Text` | Bulleted Paragraph | Bullet disc, prefix is **bolded** |
| `\| Col 1 \| Col 2 \|` | Native `Table` | Header row has a light blue background and bold dark blue text in 9.5pt font |
