const $ = (id) => document.getElementById(id);
const state = { video: null, formats: [], searchResults: [], busy: false };
$("year").textContent = new Date().getFullYear();

function escapeHtml(value = "") {
  return String(value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}
function duration(seconds = 0) {
  if (!seconds) return "Live";
  const h = Math.floor(seconds / 3600), m = Math.floor(seconds % 3600 / 60), s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}
function views(value = 0) {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}
function showStatus(message, type = "") {
  const el = $("status");
  el.textContent = message;
  el.className = `status ${type}`;
}
function hideStatus() { $("status").className = "status hidden"; }
async function api(url) {
  const response = await fetch(url);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Something went wrong.");
  return data;
}

function cardMarkup(video) {
  return `<article class="video-card" data-url="${escapeHtml(video.url)}">
    <div class="thumb"><img loading="lazy" src="${escapeHtml(video.thumbnail)}" alt=""><span class="duration">${duration(video.duration)}</span></div>
    <div class="card-info"><div class="card-title">${escapeHtml(video.title)}</div><div class="card-channel">${escapeHtml(video.author)} · ${views(video.views)} views</div></div>
  </article>`;
}
function renderResults(videos, title = "Search results") {
  $("resultsTitle").textContent = title;
  $("resultCount").textContent = `${videos.length} videos`;
  $("resultsGrid").innerHTML = videos.map(cardMarkup).join("");
  $("resultsSection").classList.toggle("hidden", videos.length === 0);
  $("resultsGrid").querySelectorAll(".video-card").forEach(card => {
    card.addEventListener("click", () => loadVideo(card.dataset.url));
  });
}
async function search(query) {
  const trimmed = query.trim();
  if (!trimmed) return;
  if (/^(https?:\/\/)?(www\.)?(youtube\.com|youtu\.be)\//i.test(trimmed)) {
    const url = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    await loadVideo(url);
    return;
  }
  $("searchButton").disabled = true;
  showStatus("Searching YouTube…", "loading");
  $("playerSection").classList.add("hidden");
  try {
    const data = await api(`/api/search?q=${encodeURIComponent(trimmed)}`);
    state.searchResults = data.results;
    hideStatus();
    renderResults(data.results);
    if (!data.results.length) showStatus("No videos found. Try a different search.");
  } catch (error) {
    showStatus(error.message, "error");
  } finally {
    $("searchButton").disabled = false;
  }
}
async function loadVideo(url) {
  showStatus("Loading video information…", "loading");
  $("playerSection").classList.add("hidden");
  try {
    const data = await api(`/api/info?url=${encodeURIComponent(url)}`);
    state.video = data.video;
    state.formats = data.formats;
    $("videoThumbnail").src = data.video.thumbnail;
    $("videoTitle").textContent = data.video.title;
    $("videoMeta").textContent = `${data.video.author} · ${duration(data.video.duration)} · ${views(data.video.views)} views`;
    $("formatCount").textContent = `${data.formats.length} formats`;
    const select = $("qualitySelect");
    select.innerHTML = "";
    data.formats.forEach(format => {
      const option = document.createElement("option");
      option.value = format.itag;
      const kind = format.hasVideo ? (format.hasAudio ? "Video + audio" : "Video only") : "Audio only";
      option.textContent = `${format.label} · ${format.container.toUpperCase()} · ${kind} · ${format.sizeLabel}`;
      select.append(option);
    });
    updateFormatNote();
    $("playerSection").classList.remove("hidden");
    $("resultsSection").classList.add("hidden");
    hideStatus();
    loadRelated(data.video.id);
    window.scrollTo({ top: $("playerSection").offsetTop - 20, behavior: "smooth" });
  } catch (error) {
    showStatus(error.message, "error");
  }
}
function updateFormatNote() {
  const format = state.formats.find(f => String(f.itag) === $("qualitySelect").value);
  if (!format) { $("formatNote").textContent = "No downloadable formats were returned."; return; }
  if (format.hasVideo && !format.hasAudio) {
    $("formatNote").textContent = "This format contains video only (no audio). Choose a combined format if available.";
  } else if (!format.hasVideo) {
    $("formatNote").textContent = "Audio-only download.";
  } else {
    $("formatNote").textContent = "This format includes both video and audio.";
  }
}
async function loadRelated(id) {
  $("relatedList").innerHTML = '<div class="skeleton-line"></div><div class="skeleton-line"></div><div class="skeleton-line"></div>';
  try {
    const data = await api(`/api/related/${encodeURIComponent(id)}`);
    $("relatedList").innerHTML = data.results.length ? data.results.map(video => `
      <div class="related-item" data-url="${escapeHtml(video.url)}">
        <img loading="lazy" src="${escapeHtml(video.thumbnail)}" alt="">
        <div><div class="related-title">${escapeHtml(video.title)}</div><div class="related-author">${escapeHtml(video.author)} · ${duration(video.duration)}</div></div>
      </div>`).join("") : '<p class="format-note">No related videos found.</p>';
    $("relatedList").querySelectorAll(".related-item").forEach(item => item.addEventListener("click", () => loadVideo(item.dataset.url)));
  } catch {
    $("relatedList").innerHTML = '<p class="format-note">Related videos are unavailable right now.</p>';
  }
}
async function downloadSelected() {
  if (!state.video || $("downloadButton").disabled) return;
  const itag = $("qualitySelect").value;
  if (!itag) return;
  const button = $("downloadButton");
  button.disabled = true;
  button.querySelector("span").textContent = "Preparing download…";
  try {
    const params = new URLSearchParams({
      id: state.video.id,
      itag: $("qualitySelect").value
    });

    const response = await fetch(`/api/download?${params}`); if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || "Download failed.");
    }
    const blob = await response.blob();
    const disposition = response.headers.get("content-disposition") || "";
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const filename = match ? decodeURIComponent(match[1]) : "youtube-video";
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
    button.querySelector("span").textContent = "Download started";
    setTimeout(() => button.querySelector("span").textContent = "Download selected format", 1800);
  } catch (error) {
    showStatus(error.message, "error");
    button.querySelector("span").textContent = "Download selected format";
  } finally {
    button.disabled = false;
  }
}
$("searchForm").addEventListener("submit", event => {
  event.preventDefault();
  search($("searchInput").value);
});
$("qualitySelect").addEventListener("change", updateFormatNote);
$("downloadButton").addEventListener("click", downloadSelected);
