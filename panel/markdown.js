(function () {
  "use strict";

  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (ch) { return entities[ch]; });
  }

  function safeUrl(url) {
    const value = String(url).replace(/&amp;/g, "&");
    return /^(https?:|mailto:)/i.test(value) ? escapeHtml(value) : "";
  }

  function inline(escaped) {
    const codeSpans = [];
    let out = escaped.replace(/`([^`\n]+)`/g, function (_, code) {
      const token = "\uE000" + codeSpans.length + "\uE000";
      codeSpans.push("<code>" + code + "</code>");
      return token;
    });
    out = out.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, function (_, alt, url) {
      const safe = safeUrl(url);
      if (!safe) return alt || "[图片]";
      return '<img src="' + safe + '" alt="' + alt + '" loading="lazy" />';
    });
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (_, label, url) {
      const safe = safeUrl(url);
      return safe ? '<a href="' + safe + '" target="_blank" rel="noopener noreferrer">' + label + "</a>" : label + " (" + url + ")";
    });
    out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
    out = out.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    out = out.replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s).,;:!?])/g, "$1<em>$2</em>");
    out = out.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    return out.replace(/\uE000(\d+)\uE000/g, function (_, index) { return codeSpans[Number(index)]; });
  }

  function isDivider(line) {
    return /^\s*([-*_])(\s*\1){2,}\s*$/.test(line);
  }

  function isTableDivider(line) {
    return /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line);
  }

  function tableCells(line) {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(function (cell) { return cell.trim(); });
  }

  function renderTable(lines, start) {
    const header = tableCells(lines[start]);
    const align = tableCells(lines[start + 1]).map(function (cell) {
      if (/^:-+:$/.test(cell)) return "center";
      if (/^-+:$/.test(cell)) return "right";
      return "left";
    });
    const rows = [];
    let index = start + 2;
    while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
      rows.push(tableCells(lines[index]));
      index++;
    }
    let html = "<table><thead><tr>";
    header.forEach(function (cell, column) {
      html += '<th style="text-align:' + align[column] + '">' + inline(cell) + "</th>";
    });
    html += "</tr></thead><tbody>";
    rows.forEach(function (row) {
      html += "<tr>";
      header.forEach(function (_, column) {
        html += '<td style="text-align:' + align[column] + '">' + inline(row[column] || "") + "</td>";
      });
      html += "</tr>";
    });
    return { html: html + "</tbody></table>", next: index };
  }

  function render(source) {
    const lines = String(source || "").replace(/\r\n?/g, "\n").split("\n");
    const html = [];
    let paragraph = [];
    let index = 0;

    function flushParagraph() {
      if (!paragraph.length) return;
      html.push("<p>" + inline(paragraph.map(escapeHtml).join("<br>")) + "</p>");
      paragraph = [];
    }

    while (index < lines.length) {
      const line = lines[index];

      if (!line.trim()) {
        flushParagraph();
        index++;
        continue;
      }

      const fence = line.match(/^```(\w*)\s*$/);
      if (fence) {
        flushParagraph();
        const body = [];
        index++;
        while (index < lines.length && !/^```\s*$/.test(lines[index])) {
          body.push(lines[index]);
          index++;
        }
        index++;
        const language = fence[1] ? ' class="language-' + fence[1] + '"' : "";
        html.push("<pre><code" + language + ">" + escapeHtml(body.join("\n")) + "</code></pre>");
        continue;
      }

      const heading = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (heading) {
        flushParagraph();
        const level = heading[1].length;
        html.push("<h" + level + ">" + inline(escapeHtml(heading[2])) + "</h" + level + ">");
        index++;
        continue;
      }

      if (isDivider(line)) {
        flushParagraph();
        html.push("<hr>");
        index++;
        continue;
      }

      if (/^\s*>/.test(line)) {
        flushParagraph();
        const quoted = [];
        while (index < lines.length && /^\s*>/.test(lines[index])) {
          quoted.push(lines[index].replace(/^\s*>\s?/, ""));
          index++;
        }
        html.push("<blockquote>" + render(quoted.join("\n")) + "</blockquote>");
        continue;
      }

      if (line.includes("|") && index + 1 < lines.length && isTableDivider(lines[index + 1])) {
        flushParagraph();
        const table = renderTable(lines, index);
        html.push(table.html);
        index = table.next;
        continue;
      }

      const bullet = line.match(/^\s*([-*+])\s+(.+)$/);
      const ordered = line.match(/^\s*(\d+)[.)]\s+(.+)$/);
      if (bullet || ordered) {
        flushParagraph();
        const tag = bullet ? "ul" : "ol";
        const pattern = bullet ? /^\s*[-*+]\s+(.+)$/ : /^\s*\d+[.)]\s+(.+)$/;
        const items = [];
        while (index < lines.length) {
          const item = lines[index].match(pattern);
          if (!item) break;
          items.push("<li>" + inline(escapeHtml(item[1])) + "</li>");
          index++;
        }
        html.push("<" + tag + ">" + items.join("") + "</" + tag + ">");
        continue;
      }

      paragraph.push(line);
      index++;
    }

    flushParagraph();
    return html.join("");
  }

  window.SessionMarkdown = { render: render };
})();
