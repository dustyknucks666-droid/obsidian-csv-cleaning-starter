// Anonymous visit counter for obsidianventuresystems.tech, sent to Umami Cloud. No cookies.
// Sends only: the page address and title, the site the visitor came from, screen size, language,
// and the names of a few clicks (buy, email, download, try sample, file chosen).
// Never sends anything from a file opened in these tools.
// Your own visits: open any page with ?nocount=1 once on each device to stop counting them (?count=1 undoes it).
(function () {
  "use strict";
  var WEBSITE = "fee68022-70a2-4212-952e-d913739ccc63";
  var ENDPOINT = "https://gateway.umami.is/api/send";
  if (location.hostname !== "obsidianventuresystems.tech" || navigator.webdriver) return;
  // A tool page framed inside OBSIDIAN Catch-up (?embed=1) is not a separate visit: send nothing from the frame.
  if (window.parent !== window && /(?:^|[?&])embed=1(?:&|$)/.test(location.search)) return;
  try {
    var params = new URLSearchParams(location.search);
    if (params.get("nocount") === "1") localStorage.setItem("obsidian.nocount", "1");
    if (params.get("count") === "1") localStorage.removeItem("obsidian.nocount");
    if (localStorage.getItem("obsidian.nocount") === "1") return;
  } catch (e) { /* storage unavailable: keep counting */ }

  function send(name, data) {
    try {
      var payload = {
        website: WEBSITE,
        hostname: location.hostname,
        url: location.pathname + location.search,
        title: document.title,
        referrer: document.referrer,
        language: navigator.language,
        screen: screen.width + "x" + screen.height
      };
      if (name) {
        payload.name = name;
        if (data) payload.data = data;
      }
      fetch(ENDPOINT, {
        method: "POST",
        keepalive: true,
        credentials: "omit",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "event", payload: payload })
      }).catch(function () {});
    } catch (e) { /* never break the page */ }
  }

  send();

  document.addEventListener("click", function (event) {
    var el = event.target && event.target.closest ? event.target.closest("a, button") : null;
    if (!el) return;
    var href = el.getAttribute("href") || "";
    if (href.indexOf("buy.stripe.com") !== -1) {
      send("buy-click", { link: href.split("?")[0].split("/").pop() });
    } else if (href.indexOf("mailto:") === 0) {
      var decoded = href;
      try { decoded = decodeURIComponent(href); } catch (e) { /* keep raw */ }
      send(/free.?sample/i.test(decoded) ? "free-sample-click" : "email-click");
    } else if (/^download/i.test(el.id || "")) {
      send("download", { button: el.id });
    } else if (el.id === "sample" || /sample/i.test(el.id || "")) {
      send("try-sample");
    }
  }, true);

  var fileCounted = false;
  function fileChosen(event) {
    var input = event.target;
    if (event.type === "change" && !(input && input.type === "file")) return;
    if (fileCounted) return;
    fileCounted = true;
    send("file-loaded");
  }
  document.addEventListener("change", fileChosen, true);
  document.addEventListener("drop", fileChosen, true);
})();
