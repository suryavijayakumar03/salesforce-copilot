(function (root) {
  "use strict";
  function esc(value) { return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&#39;"); }
  function safeUrl(raw) { try { var original = raw.trim(), decoded = decodeURIComponent(original).trim(); if (!/^(https?:\/\/|mailto:)/i.test(decoded)) return null; var u = new URL(original); return ["http:", "https:", "mailto:"].indexOf(u.protocol) === -1 ? null : u.href; } catch (e) { return null; } }
  function inline(value) {
    var stash = []; function hold(html) { stash.push(html); return "\u0000" + (stash.length - 1) + "\u0000"; }
    value = value.replace(/`([^`\n]+)`/g, function (_, c) { return hold("<code>" + esc(c) + "</code>"); });
    value = value.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_, alt) { return esc(alt); });
    value = value.replace(/\[([^\]]+)\]\(([^)]+)\)/g, function (_, label, target) { var href = safeUrl(target.trim()); return href ? hold("<a href=\"" + esc(href) + "\" target=\"_blank\" rel=\"noopener noreferrer\">" + esc(label) + "</a>") : esc(label); });
    value = esc(value).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_]+)__/g, "<strong>$1</strong>");
    return value.replace(/\u0000(\d+)\u0000/g, function (_, n) { return stash[Number(n)]; });
  }
  function renderMarkdown(markdown) {
    var lines = String(markdown == null ? "" : markdown).replace(/\r\n?/g, "\n").split("\n"), out = [], i = 0;
    while (i < lines.length) {
      var line = lines[i], m;
      if (/^\s*```/.test(line)) { var code = [], lang = line.match(/^\s*```\s*([^ ]*)/)[1] || ""; i++; while (i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i++]); if (i < lines.length) i++; out.push("<pre><code" + (lang ? " data-language=\"" + esc(lang) + "\"" : "") + ">" + esc(code.join("\n")) + "</code></pre>"); continue; }
      m = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/); if (m) { out.push("<h" + m[1].length + ">" + inline(m[2]) + "</h" + m[1].length + ">"); i++; continue; }
      if (/^\s*>/.test(line)) { var q = []; while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, "")); out.push("<blockquote>" + inline(q.join("\n")).replace(/\n/g, "<br>") + "</blockquote>"); continue; }
      if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) { var ordered = /^\s*\d+[.)]\s+/.test(line), items = [], p = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*+]\s+(.*)$/; while (i < lines.length && p.test(lines[i])) items.push(inline(lines[i++].match(p)[1])); out.push("<" + (ordered ? "ol" : "ul") + ">" + items.map(function (x) { return "<li>" + x + "</li>"; }).join("") + "</" + (ordered ? "ol" : "ul") + ">"); continue; }
      if (line.indexOf("|") !== -1 && i + 1 < lines.length) { var separatorCells = lines[i + 1].trim().replace(/^\||\|$/g, "").split("|").map(function (c) { return c.trim(); }); if (separatorCells.length && separatorCells.every(function (c) { return /^:?-{3,}:?$/.test(c); })) { var cells = function (s) { return s.trim().replace(/^\||\|$/g, "").split("|").map(function (c) { return inline(c.trim()); }); }, headers = cells(line), rows = []; i += 2; while (i < lines.length && lines[i].indexOf("|") !== -1 && lines[i].trim()) rows.push(cells(lines[i++])); out.push("<div class=\"table-wrap\"><table><thead><tr>" + headers.map(function (x) { return "<th scope=\"col\">" + x + "</th>"; }).join("") + "</tr></thead><tbody>" + rows.map(function (r) { return "<tr>" + headers.map(function (_, n) { return "<td>" + (r[n] || "") + "</td>"; }).join("") + "</tr>"; }).join("") + "</tbody></table></div>"); continue; } }
      if (!line.trim()) { i++; continue; } var para = [line]; i++; while (i < lines.length && lines[i].trim() && !/^\s*(#{1,6})\s+|^\s*```|^\s*>|^\s*[-*+]\s+|^\s*\d+[.)]\s+/.test(lines[i])) para.push(lines[i++]); out.push("<p>" + inline(para.join("\n")).replace(/\n/g, "<br>") + "</p>");
    } return out.join("");
  }
  root.renderMarkdown = renderMarkdown; if (typeof module !== "undefined") module.exports = { renderMarkdown };
})(typeof window !== "undefined" ? window : globalThis);
