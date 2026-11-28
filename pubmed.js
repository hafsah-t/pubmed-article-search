const form = document.getElementById("pubmed-form");
const input = document.getElementById("pubmed-id");
const scopeInputs = form.querySelectorAll('input[name="articleScope"]');
const statusMessage = document.getElementById("status");
const button = form.querySelector('button[type="submit"]');
const results = document.getElementById("results");

// (number of similar articles to include).
const VALID_SCOPES = ["0", "5", "10"];

// A PMID is 8 digits with no leading zeroes.
const PMID_PATTERN = /^[1-9]\d{7}$/;

// Colors and font used in the charts 
const MESH_COLOR = "#4B9CD3";     
const KEYWORD_COLOR = "#F2B84B";  
const CHART_BG = "#13294B";       
const YEAR_COLOR = "#00A5AD";     
const CHART_FONT = '"Open Sans", "Helvetica Neue", Helvetica, Arial, sans-serif';

// ---------- Fetching and parsing ----------
//test push

// Publication year of an article (or null if none can be found).
// Order: journal issue date -> MedlineDate (e.g. "2019 Jan-Feb")
// -> electronic article date -> date added to PubMed.
function parsePublicationYear(article) {
    const text = selector =>
        article.querySelector(selector)?.textContent.trim() || "";

    const candidates = [
        text("Journal > JournalIssue > PubDate > Year"),
        text("Journal > JournalIssue > PubDate > MedlineDate"),
        text("Article > ArticleDate > Year"),
        text('PubMedPubDate[PubStatus="pubmed"] > Year')
    ];

    for (const value of candidates) {
        const match = value.match(/\b\d{4}\b/);

        if (match) {
            return Number(match[0]);
        }
    }

    return null;
}

// Parse article metadata from a <PubmedArticle> XML node.
function parseArticle(article) {
    const getText = selector =>
        article.querySelector(selector)?.textContent.trim() || "";

    // Extract abstract sections.
    const abstract = Array.from(
        article.querySelectorAll("Abstract > AbstractText")
    ).map(section => {
        const label = section.getAttribute("Label");
        const text = section.textContent.trim();

        return label ? `${label}: ${text}` : text;
    }).join("\n\n");

    // Extract MeSH descriptors, major topic flags,
    // and associated qualifiers.
    const meshTerms = Array.from(
        article.querySelectorAll("MeshHeadingList > MeshHeading")
    ).map(heading => {
        const descriptor = heading.querySelector("DescriptorName");

        const term = descriptor?.textContent.trim() || "";
        const majorTopic = descriptor?.getAttribute("MajorTopicYN") === "Y";

        const qualifiers = Array.from(
            heading.querySelectorAll("QualifierName")
        ).map(qualifier => ({
            term: qualifier.textContent.trim(),
            majorTopic: qualifier.getAttribute("MajorTopicYN") === "Y"
        })).filter(qualifier => qualifier.term);

        return { term, majorTopic, qualifiers };
    }).filter(item => item.term);

    // Extract author-supplied keywords.
    const keywords = Array.from(
        article.querySelectorAll("KeywordList > Keyword")
    ).map(keyword => keyword.textContent.trim()).filter(Boolean);

    return {
        pmid: getText("MedlineCitation > PMID"),
        title: getText("ArticleTitle"),
        year: parsePublicationYear(article),
        abstract,
        meshTerms,
        keywords
    };
}

// Parse an XML response or throw a readable error.
function parseXml(text, errorMessage) {
    const xml = new DOMParser().parseFromString(text, "application/xml");

    if (xml.querySelector("parsererror")) {
        throw new Error(errorMessage);
    }

    return xml;
}

// Fetch the original article by PMID.
async function fetchPubMedArticle(pmid) {
    if (!PMID_PATTERN.test(pmid)) {
        throw new Error("Please enter a valid PMID");
    }

    const url = new URL(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi"
    );

    url.search = new URLSearchParams({
        db: "pubmed",
        id: pmid,
        retmode: "xml"
    }).toString();

    const response = await fetch(url);

    if (!response.ok) {
        throw new Error(`Article request failed (${response.status}).`);
    }

    const xml = parseXml(
        await response.text(),
        "Could not parse the PubMed response."
    );

    const article = xml.querySelector("PubmedArticle");

    if (!article) {
        throw new Error("No journal article found for this PubMed ID.");
    }

    return parseArticle(article);
}

// Retrieve similar article PMIDs using ELink (up to `limit`).
async function fetchSimilarArticlePmids(pmid, limit) {
    const url = new URL(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/elink.fcgi"
    );

    url.search = new URLSearchParams({
        dbfrom: "pubmed",
        db: "pubmed",
        id: pmid,
        cmd: "neighbor",
        linkname: "pubmed_pubmed",
        retmode: "xml"
    }).toString();

    const response = await fetch(url);

    if (!response.ok) {
        throw new Error(
            `Similar articles request failed (${response.status}).`
        );
    }

    const xmlText = await response.text();

    const xml = parseXml(
        xmlText,
        "Could not parse the similar articles response."
    );

    const linkSet = Array.from(xml.querySelectorAll("LinkSetDb")).find(
        set => set.querySelector("LinkName")?.textContent.trim() ===
            "pubmed_pubmed"
    );

    if (!linkSet) {
        console.warn("No similar article link set found:", xmlText);
        return [];
    }

    // Preserve NCBI's returned order and exclude duplicates
    // and the original article.
    const seen = new Set([pmid]);
    const pmids = [];

    for (const id of linkSet.querySelectorAll(":scope > Link > Id")) {
        const similarPmid = id.textContent.trim();

        if (/^\d+$/.test(similarPmid) && !seen.has(similarPmid)) {
            seen.add(similarPmid);
            pmids.push(similarPmid);
        }

        if (pmids.length >= limit) {
            break;
        }
    }

    return pmids;
}

// Fetch metadata for the similar articles in one request.
async function fetchSimilarArticles(pmid, limit) {
    const similarPmids = await fetchSimilarArticlePmids(pmid, limit);

    if (similarPmids.length === 0) {
        return [];
    }

    const url = new URL(
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi"
    );

    url.search = new URLSearchParams({
        db: "pubmed",
        id: similarPmids.join(","),
        retmode: "xml"
    }).toString();

    const response = await fetch(url);

    if (!response.ok) {
        throw new Error(
            `Similar article metadata request failed (${response.status}).`
        );
    }

    const xml = parseXml(
        await response.text(),
        "Could not parse similar article metadata."
    );

    const articles = Array.from(
        xml.querySelectorAll("PubmedArticle")
    ).map(parseArticle);

    // EFetch may return records in a different order.
    // Restore the order returned by ELink.
    const rank = new Map(similarPmids.map((id, index) => [id, index]));

    articles.sort(
        (a, b) =>
            (rank.get(a.pmid) ?? Infinity) - (rank.get(b.pmid) ?? Infinity)
    );

    return articles.slice(0, limit);
}

// ---------- Term helpers ----------

// Lowercased MeSH descriptor names (qualifiers excluded).
const getMeshDescriptors = article =>
    article.meshTerms.map(item => item.term.toLowerCase());

const getKeywords = article =>
    article.keywords.map(keyword => keyword.toLowerCase());

// Display text for one MeSH heading:
// "descriptor* / qualifier1, qualifier2*" (* = major topic).
function formatMeshHeading(item) {
    const descriptor = item.term.toLowerCase() + (item.majorTopic ? "*" : "");

    if (item.qualifiers.length === 0) {
        return descriptor;
    }

    const qualifiers = item.qualifiers.map(
        qualifier =>
            qualifier.term.toLowerCase() + (qualifier.majorTopic ? "*" : "")
    );

    return `${descriptor} / ${qualifiers.join(", ")}`;
}

// Count how many articles contain each term
// (an article counts once per term).
function countTerms(articles, getTerms) {
    const counts = new Map();

    articles.forEach(article => {
        new Set(getTerms(article)).forEach(term => {
            counts.set(term, (counts.get(term) || 0) + 1);
        });
    });

    return counts;
}

// Top N terms by count; ties are broken alphabetically.
function topTerms(counts, n = 5) {
    return Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, n);
}

// ---------- DOM helpers ----------

function createElement(tag, text, className = "") {
    const element = document.createElement(tag);
    element.textContent = text;

    if (className) {
        element.className = className;
    }

    return element;
}

// Escape text before placing it in Highcharts' HTML tooltip.
function escapeHtml(value) {
    return String(value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function createChartContainer(parent) {
    const container = document.createElement("div");
    container.className = "chart";
    parent.appendChild(container);
    return container;
}

// Title + abstract of the submitted article.
// Returns the row element: abstract on the left, first chart goes on the right.
function displayTitleAndAbstract(article, parent) {
    parent.appendChild(
        createElement(
            "h3",
            `Title: ${article.title || "Untitled article"}`
        )
    );

    const row = document.createElement("div");
    row.className = "abstract-row";

    const textCol = document.createElement("div");
    textCol.className = "abstract-text";

    const abstract = document.createElement("p");
    abstract.className = "abstract";
    abstract.appendChild(createElement("strong", "Abstract:"));
    abstract.appendChild(document.createTextNode(
        ` ${article.abstract || "No abstract available."}`
    ));

    textCol.appendChild(abstract);
    row.appendChild(textCol);
    parent.appendChild(row);
    return row;
}

// "MeSH Terms: a; b; c" and "Keywords: x; y; z" lines under the abstract.
function displayTermLines(article, parent) {
    const addLine = (label, items) => {
        const p = document.createElement("p");
        p.appendChild(createElement("strong", `${label}:`));
        p.appendChild(document.createTextNode(
            ` ${items.length ? items.join("; ") : "None available."}`
        ));
        parent.appendChild(p);
    };

    addLine("MeSH Terms", article.meshTerms.map(formatMeshHeading));
    addLine("Keywords", getKeywords(article));
}

function displayCombinedTermLines(articles, parent) {
    const uniqueItems = items => {
        const seen = new Set();

        return items
            .filter(item => {
                const key = item.trim().toLowerCase();

                if (!key || seen.has(key)) {
                    return false;
                }

                seen.add(key);
                return true;
            })
            .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    };

    const meshTerms = uniqueItems(
        articles.flatMap(article =>
            article.meshTerms.map(formatMeshHeading)
        )
    );

    const keywords = uniqueItems(
        articles.flatMap(article => getKeywords(article))
    );

    const addLine = (label, items) => {
        const p = document.createElement("p");
        p.appendChild(createElement("strong", `${label}:`));
        p.appendChild(document.createTextNode(
            ` ${items.length ? items.join("; ") : "None available."}`
        ));
        parent.appendChild(p);
    };

    addLine("All MeSH Terms", meshTerms);
    addLine("All Keywords", keywords);
}

// Numbered list: "ID: Article title" (ID is linked).
function displaySimilarArticlesList(articles, parent) {
    parent.appendChild(
        createElement("h2", "Similar Articles:")
    );

    const list = document.createElement("ol");
    list.className = "similar-list";

    articles.forEach(article => {
        const item = document.createElement("li");

        const link = createElement("a", article.pmid);
        link.href = `https://pubmed.ncbi.nlm.nih.gov/${article.pmid}/`;
        link.target = "_blank";
        link.rel = "noopener noreferrer";

        item.appendChild(link);
        item.appendChild(document.createTextNode(
            `: ${article.title || "Untitled article"}`
        ));
        list.appendChild(item);
    });

    parent.appendChild(list);
}

// ---------- Charts ----------

function renderChart(container, options) {
    Highcharts.chart(container, Highcharts.merge({
        chart: {
            backgroundColor: CHART_BG,
            style: { fontFamily: CHART_FONT }
        },
        title: { style: { color: "#FFFFFF" } },
        subtitle: { style: { color: "#D6E4F0" } },
        credits: { enabled: false },
        legend: { enabled: false },
        xAxis: {
            labels: { style: { color: "#FFFFFF" } },
            title: { style: { color: "#D6E4F0" } },
            lineColor: "#6E85A3",
            tickColor: "#6E85A3"
        },
        yAxis: {
            min: 0,
            allowDecimals: false,
            labels: { style: { color: "#FFFFFF" } },
            title: { style: { color: "#D6E4F0" } },
            gridLineColor: "#2F4770"
        },
        plotOptions: {
            series: {
                dataLabels: { style: { color: "#FFFFFF", textOutline: "none" } }
            }
        }
    }, options));
}

// Column chart: total MeSH terms vs. total keywords for one article.
function renderTotalsChart(article, parent) {
    renderChart(createChartContainer(parent), {
        chart: { type: "column" },
        title: { text: "Total MeSH Terms and Keywords" },
        xAxis: { categories: ["MeSH terms", "Keywords"] },
        yAxis: { title: { text: "Total terms" } },
        plotOptions: { column: { colorByPoint: true } },
        colors: [MESH_COLOR, KEYWORD_COLOR],
        series: [{
            name: "Total",
            data: [
                getMeshDescriptors(article).length,
                getKeywords(article).length
            ],
            dataLabels: { enabled: true }
        }]
    });
}

// Horizontal bar chart of the most common terms.
function renderTopTermsChart(parent, title, subtitle, color, entries) {
    const container = createChartContainer(parent);

    if (entries.length === 0) {
        container.textContent = `${title}: no data available.`;
        return;
    }

    renderChart(container, {
        chart: { type: "bar" },
        title: { text: title },
        subtitle: { text: subtitle },
        xAxis: { categories: entries.map(([term]) => term) },
        yAxis: { title: { text: "Number of articles" } },
        tooltip: { pointFormat: "<b>{point.y}</b> article(s)" },
        series: [{
            name: "Articles",
            color,
            data: entries.map(([, count]) => count)
        }]
    });
}


// Remove charts from a previous search.
function clearResults() {
    Highcharts.charts.filter(Boolean).forEach(chart => chart.destroy());
    results.replaceChildren();
}

// ---------- Form handling ----------

// Value of the checked radio button ("" if none is checked).
const getScope = () =>
    form.querySelector('input[name="articleScope"]:checked')?.value ?? "";

// Clear the validation message once the user fixes the input.
input.addEventListener("input", () => {
    input.removeAttribute("aria-invalid");
    statusMessage.textContent = "";
});

form.addEventListener("submit", async function(event) {
    event.preventDefault();

    clearResults();
    statusMessage.textContent = "";

    const pmid = input.value.trim();

    if (!PMID_PATTERN.test(pmid)) {
        statusMessage.textContent = "Please enter a valid PMID";
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
    }

    if (!VALID_SCOPES.includes(getScope())) {
        statusMessage.textContent =
            "Please select if the results should only be for the submitted article or should include similar articles.";
        return;
    }

    const requestedSimilar = Number(getScope()); // 0, 5, or 10

    input.removeAttribute("aria-invalid");
    button.disabled = true;

    try {
        const original = await fetchPubMedArticle(pmid);

        // Abstract (left) and totals chart (right) share one row.
        const topRow = displayTitleAndAbstract(original, results);

        // ----- Single article: abstract, MeSH/keyword lines, totals chart.
        if (requestedSimilar === 0) {
            displayTermLines(original, topRow.querySelector(".abstract-text"));
            renderTotalsChart(original, topRow);

            console.log("Original article:", original);
            return;
        }

        // ----- With similar articles: title, abstract + totals chart first.
        displayTermLines(original, topRow.querySelector(".abstract-text"));
        renderTotalsChart(original, topRow);
    

        const similar = await fetchSimilarArticles(original.pmid, requestedSimilar);

        if (similar.length === 0) {
            results.appendChild(createElement(
                "p",
                "No similar articles were found for this PubMed ID.",
                "note"
            ));
        } else {
            results.appendChild(
                createElement("h2", "Results across Similar Articles:")
            );

            if (similar.length < requestedSimilar) {
                results.appendChild(createElement(
                    "p",
                    `Only ${similar.length} similar article(s) exist for this PubMed ID ` +
                    `(${requestedSimilar} requested). Results below use ${similar.length}.`,
                    "note"
                ));
            }

            const all = [original, ...similar];
            const subtitle =
                `Across the submitted article and ${similar.length} similar article(s)`;

            // Similar-article charts are placed side by side.
            const chartRow = document.createElement("div");
            chartRow.className = "chart-row";
            results.appendChild(chartRow);

            renderTopTermsChart(
                chartRow,
                "Top 5 MeSH Terms",
                subtitle,
                MESH_COLOR,
                topTerms(countTerms(all, getMeshDescriptors))
            );

            renderTopTermsChart(
                chartRow,
                "Top 5 Keywords",
                subtitle,
                KEYWORD_COLOR,
                topTerms(countTerms(all, getKeywords))
            );

            displayCombinedTermLines(all, results);
  
            displaySimilarArticlesList(similar, results);
        }

        console.log("Original article:", original);
        console.log("Similar articles:", similar);

    } catch (error) {
        statusMessage.textContent = error.message;
        console.error("PubMed API error:", error);

    } finally {
        button.disabled = false;
    }
});
