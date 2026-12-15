import { useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import CashFlowDrill from "./CashFlowDrill.jsx";
import { isOneOffName } from "../../utils/oneOff.js";
import { useInspector } from "../../contexts/inspector.js";
import "../../components/ReportTable.css";

// Build a currency/decimal formatter. A currency code (e.g. "USD", "PLN")
// formats with that symbol; null formats a plain decimal — used when an
// original-currency report mixes currencies and no single symbol is correct.
const makeValueFormatter = (currencyCode) => {
  const nf = currencyCode
    ? new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: currencyCode,
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
    : new Intl.NumberFormat("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
  // Parentheses for negative values, matching the ledger convention.
  return (value) => {
    const amount = value ?? 0;
    return amount < 0
      ? `(${nf.format(Math.abs(amount))})`
      : nf.format(amount);
  };
};

// Default USD formatter (Summary / By Period tabs pass no currencyCode).
const formatCurrency = makeValueFormatter("USD");

// Recursively collect leaf category names from a cash flow node
const collectLeafCategories = (node) => {
  if (!node || typeof node !== "object") {
    return [];
  }

  const hasChildren = Array.isArray(node.children) && node.children.length > 0;
  if (!hasChildren) {
    return typeof node.name === "string" && node.name.trim() ? [node.name] : [];
  }

  return node.children.flatMap((child) => collectLeafCategories(child));
};

// Build a map of cash flow node paths to their total values
const buildCashFlowValueMap = (nodes, path = [], map = new Map()) => {
  if (!Array.isArray(nodes)) {
    return map;
  }

  for (const node of nodes) {
    const key = [...path, node.name].join(">");
    map.set(key, node.total ?? 0);
    if (Array.isArray(node.children) && node.children.length > 0) {
      buildCashFlowValueMap(node.children, [...path, node.name], map);
    }
  }

  return map;
};

// Render cash flow report rows recursively
const renderCashFlowRows = (
  nodes,
  level = 0,
  path = [],
  comparisonMaps = [],
  collapsedPaths = new Set(),
  onToggle = () => {},
  onValueDoubleClick = () => {},
  highlightedPaths = new Set(),
  onToggleHighlight = () => {},
  formatValue = formatCurrency,
  showTotalColumn = false
) => {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    return [];
  }

  return nodes.flatMap((node) => {
    const hasChildren =
      Array.isArray(node.children) && node.children.length > 0;
    const pathKey = [...path, node.name].join(">");
    const isCollapsed = collapsedPaths.has(pathKey);
    const comparisonValues = comparisonMaps.map(
      (map) => map?.get(pathKey) ?? 0
    );
    const hasNonZeroValue =
      (node.total ?? 0) !== 0 ||
      comparisonValues.some((value) => (value ?? 0) !== 0);
    // The periods are contiguous and non-overlapping (see showTotalColumn),
    // so the row total is simply the sum across the period columns.
    const rowTotal = comparisonValues.reduce(
      (sum, value) => sum + (value ?? 0),
      node.total ?? 0
    );
    const isHighlighted = highlightedPaths.has(pathKey);

    const childrenRows =
      hasChildren && !isCollapsed
        ? renderCashFlowRows(
            node.children,
            level + 1,
            [...path, node.name],
            comparisonMaps,
            collapsedPaths,
            onToggle,
            onValueDoubleClick,
            highlightedPaths,
            onToggleHighlight,
            formatValue,
            showTotalColumn
          )
        : [];

    if (!hasNonZeroValue && childrenRows.length === 0) {
      return [];
    }

    const row = (
      <tr
        key={pathKey}
        data-level={level}
        className={
          isHighlighted ? "balance-report-table__row--highlighted" : ""
        }
      >
        <td
          className="balance-report-table__name"
          style={{ "--report-indent-level": level }}
          onClick={() => onToggleHighlight(pathKey)}
        >
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onToggle(pathKey);
            }}
            disabled={!hasChildren}
            className="cash-flow-report__toggle-button"
            aria-label={
              hasChildren
                ? `${isCollapsed ? "Expand" : "Collapse"} ${node.name}`
                : undefined
            }
          >
            {hasChildren ? (isCollapsed ? "+" : "−") : "\u00a0"}
          </button>
          <span
            className="balance-report-table__name-text"
            onClick={(event) => {
              event.stopPropagation();
              onToggleHighlight(pathKey);
            }}
          >
            {node.name}
          </span>
        </td>
        <td
          className={`balance-report-table__value ${
            (node.total ?? 0) < 0 ? "balance-report-table__value--negative" : ""
          }`}
          onDoubleClick={() => onValueDoubleClick(node, pathKey, 0)}
        >
          {formatValue(node.total ?? 0)}
        </td>
        {comparisonValues.map((value, index) => (
          <td
            key={`${pathKey}-comparison-${index}`}
            className={`balance-report-table__value ${
              value < 0 ? "balance-report-table__value--negative" : ""
            }`}
            onDoubleClick={() => onValueDoubleClick(node, pathKey, index + 1)}
          >
            {formatValue(value)}
          </td>
        ))}
        {showTotalColumn && (
          <td
            className={`balance-report-table__value cash-flow-report__total-cell ${
              rowTotal < 0 ? "balance-report-table__value--negative" : ""
            }`}
          >
            {formatValue(rowTotal)}
          </td>
        )}
      </tr>
    );

    return hasChildren ? [row, ...childrenRows] : [row];
  });
};

// Cash Flow Report Component
export default function CashFlowReport({
  reports,
  periodLabels,
  collapsedPaths,
  onTogglePath,
  periods = [],
  currencyCode = "USD",
  filterAccounts = [],
  filterCategories = [],
  currencyMode = "usd",
  showTotalColumn = false,
}) {
  const formatValue = useMemo(
    () => makeValueFormatter(currencyCode),
    [currencyCode]
  );
  const activeReports = Array.isArray(reports)
    ? reports.slice(
        0,
        Math.min(periodLabels?.length ?? reports.length, reports.length)
      )
    : [];
  const baseReport = activeReports[0];
  const hasReport = Array.isArray(baseReport) && baseReport.length > 0;
  const comparisonMaps = activeReports
    .slice(1)
    .map((report) => buildCashFlowValueMap(report));
  const activeLabels = Array.isArray(periodLabels)
    ? periodLabels.slice(0, activeReports.length)
    : [];
  const [categoryColumnWidth, setCategoryColumnWidth] = useState(260);
  const [highlightedRows, setHighlightedRows] = useState(new Set());
  const tableRef = useRef(null);
  const dragCleanup = useRef(() => {});
  const activePeriods = Array.isArray(periods)
    ? periods.slice(0, activeReports.length)
    : [];

  const toggleRowHighlight = (pathKey) => {
    setHighlightedRows((prev) => {
      const next = new Set(prev);
      if (next.has(pathKey)) {
        next.delete(pathKey);
      } else {
        next.add(pathKey);
      }
      return next;
    });
  };

  useEffect(() => {
    return () => {
      dragCleanup.current();
    };
  }, []);

  const inspector = useInspector();


  // Handle double-click on value cells to load transactions
  const handleValueDoubleClick = (node, pathKey, periodIndex) => {
    const period = activePeriods[periodIndex];
    if (!period || !period.fromDate || !period.toDate) {
      return;
    }

    // Leaves under the clicked node come from the full COA tree; intersect them
    // with the report's category filter so the drill-down matches the filtered
    // totals (CR054 — an unfiltered drill-down showed categories outside the
    // chip selection). Empty filter ⇒ no restriction.
    let categories = Array.from(new Set(collectLeafCategories(node)));
    if (Array.isArray(filterCategories) && filterCategories.length > 0) {
      const allowed = new Set(filterCategories);
      categories = categories.filter((c) => allowed.has(c));
    }
    if (!categories.length) {
      return;
    }

    const pathLabel =
      (pathKey && pathKey.includes(">") && pathKey.split(">").join(" / ")) ||
      node?.name ||
      "Category";
    const periodLabel =
      activeLabels[periodIndex] ??
      period.label ??
      (period.fromDate && period.toDate
        ? `${period.fromDate} to ${period.toDate}`
        : `Period ${periodIndex + 1}`);

    const title = `${pathLabel} - ${periodLabel}`;
    const query = {
      categories,
      accounts: filterAccounts,
      fromDate: period.fromDate,
      toDate: period.toDate,
    };

    // A figure's transactions open in the Workbench's side inspector (CR105 S4; the
    // classic modal went with the classic layout in S6c).
    inspector?.open({
      key: `cf:${currencyMode}:${JSON.stringify(query)}`,
      title,
      content: (
        <CashFlowDrill query={query} title={title} formatCurrency={formatValue} currencyMode={currencyMode} />
      ),
    });
  };

  // Handle column resizing
  const startResizingCategory = (event) => {
    event.preventDefault();
    const tableRect = tableRef.current?.getBoundingClientRect();
    if (!tableRect) {
      return;
    }

    const minWidth = 160;
    const maxWidth = 520;

    const updateWidth = (clientX) => {
      const rect = tableRef.current?.getBoundingClientRect() ?? tableRect;
      if (!rect || rect.width <= 0) {
        return;
      }
      const relativeX = Math.min(Math.max(0, clientX - rect.left), rect.width);
      const clamped = Math.min(maxWidth, Math.max(minWidth, relativeX));
      setCategoryColumnWidth(clamped);
    };

    const handlePointerMove = (moveEvent) => {
      updateWidth(moveEvent.clientX);
    };

    const stopResizing = () => {
      document.body.style.cursor = "";
      document.removeEventListener("mousemove", handlePointerMove);
      document.removeEventListener("mouseup", stopResizing);
      dragCleanup.current = () => {};
    };

    dragCleanup.current = stopResizing;

    document.body.style.cursor = "col-resize";
    document.addEventListener("mousemove", handlePointerMove);
    document.addEventListener("mouseup", stopResizing);
    updateWidth(event.clientX);
  };

  return (
    <section className="balance-content cash-flow-report">
      {hasReport ? (
        <>
          <div className="balance-report report-table">
            <div className="balance-report__table-wrapper">
              <table className="balance-report-table" ref={tableRef}>
                {/* CR088 P4: this used to be a `.budget-region` CARD above the table —
                    border, shadow, accent bar and a 1.35rem uppercase green line
                    reading "Cash Flow Comparison", which is what the page's own
                    <h1> already says. Once the rows dropped to 0.8rem the banner
                    was heavier than the report it introduced. The words are kept
                    where they belong: a <caption> is the table's accessible name,
                    so screen readers and print still get it. */}
                <caption className="report-table__caption">
                  Cash Flow Comparison
                </caption>
                <colgroup>
                  <col style={{ width: `${categoryColumnWidth}px` }} />
                  <col />
                  {activeLabels.slice(1).map((_, index) => (
                    <col key={`cashflow-period-col-${index + 2}`} />
                  ))}
                  {showTotalColumn && <col />}
                </colgroup>
                <thead>
                  <tr>
                    <th className="balance-report-table__category">
                      <span>Category</span>
                      <span
                        className="balance-report-table__column-resizer"
                        role="presentation"
                        onMouseDown={startResizingCategory}
                      />
                    </th>
                    <th>{activeLabels[0] ?? "Period 1"}</th>
                    {activeLabels.slice(1).map((label, index) => (
                      <th key={`cashflow-period-header-${index + 2}`}>
                        {label}
                      </th>
                    ))}
                    {showTotalColumn && (
                      <th className="cash-flow-report__total-cell">Total</th>
                    )}
                  </tr>
                </thead>
                <tbody>
                  {(() => {
                    const render = (nodes) =>
                      renderCashFlowRows(
                        nodes,
                        0,
                        [],
                        comparisonMaps,
                        collapsedPaths,
                        onTogglePath,
                        handleValueDoubleClick,
                        highlightedRows,
                        toggleRowHighlight,
                        formatValue,
                        showTotalColumn
                      );
                    const body = baseReport.filter(
                      (n) => (n.name ?? "").toLowerCase() !== "net cash flow"
                    );
                    // One-offs below the line, as on Budget Analysis: the pages lift them out of
                    // Expense (liftOneOffTotals), and the net before them sits right above them.
                    const at = body.findIndex((n) => isOneOffName(n?.name));
                    if (at < 0) return render(body);
                    const oneOffsBy = activeReports.map((report) =>
                      Array.isArray(report)
                        ? report
                            .filter((n) => isOneOffName(n?.name))
                            .reduce((sum, n) => sum + (n.total ?? 0), 0)
                        : 0
                    );
                    // No one-offs in any column: the subtotal would just repeat the net.
                    if (oneOffsBy.every((v) => v === 0)) return render(body);
                    const values = activeReports.map((report, i) => {
                      if (!Array.isArray(report)) return 0;
                      const net =
                        report.find(
                          (n) => (n.name ?? "").toLowerCase() === "net cash flow"
                        )?.total ?? 0;
                      return net - oneOffsBy[i];
                    });
                    const total = values.reduce((sum, v) => sum + v, 0);
                    const valueCell = (val, key, extra = "") => (
                      <td
                        key={key}
                        className={`balance-report-table__value${extra} ${
                          val < 0 ? "balance-report-table__value--negative" : ""
                        }`}
                      >
                        {formatValue(val)}
                      </td>
                    );
                    return [
                      ...render(body.slice(0, at)),
                      <tr key="net-before-one-offs" className="balance-report-table__totals-row">
                        <td className="balance-report-table__name">
                          <span className="balance-report-table__name-text balance-report-table__name-text--bold">
                            Net before one-offs
                          </span>
                        </td>
                        {values.map((v, i) => valueCell(v, `nbo-${i}`))}
                        {showTotalColumn &&
                          valueCell(total, "nbo-total", " cash-flow-report__total-cell")}
                      </tr>,
                      ...render(body.slice(at)),
                    ];
                  })()}
                </tbody>
                <tfoot>
                  {(() => {
                    const netNode = baseReport.find(
                      (n) => (n.name ?? "").toLowerCase() === "net cash flow"
                    );
                    if (!netNode) return null;
                    const netValues = [
                      netNode.total ?? 0,
                      ...comparisonMaps.map((_, index) => {
                        const compReport = activeReports[index + 1];
                        if (!Array.isArray(compReport)) return 0;
                        const node = compReport.find(
                          (n) =>
                            (n.name ?? "").toLowerCase() === "net cash flow"
                        );
                        return node?.total ?? 0;
                      }),
                    ];
                    const netTotal = netValues.reduce(
                      (sum, value) => sum + value,
                      0
                    );
                    return (
                      <tr className="balance-report-table__net-cash-flow">
                        <td className="balance-report-table__name">
                          <span className="balance-report-table__name-text">
                            Net Cash Flow
                          </span>
                        </td>
                        {netValues.map((val, index) => (
                          <td
                            key={`net-cash-flow-${index}`}
                            className={`balance-report-table__value ${
                              val < 0
                                ? "balance-report-table__value--negative"
                                : ""
                            }`}
                          >
                            {formatValue(val)}
                          </td>
                        ))}
                        {showTotalColumn && (
                          <td
                            className={`balance-report-table__value cash-flow-report__total-cell ${
                              netTotal < 0
                                ? "balance-report-table__value--negative"
                                : ""
                            }`}
                          >
                            {formatValue(netTotal)}
                          </td>
                        )}
                      </tr>
                    );
                  })()}
                </tfoot>
              </table>
            </div>
          </div>
        </>
      ) : (
        <p className="balance-report-empty">
          Generate a report to view the cash flow details.
        </p>
      )}
    </section>
  );
}

CashFlowReport.propTypes = {
  reports: PropTypes.arrayOf(PropTypes.array),
  periodLabels: PropTypes.arrayOf(PropTypes.string),
  collapsedPaths: PropTypes.instanceOf(Set),
  onTogglePath: PropTypes.func,
  periods: PropTypes.arrayOf(PropTypes.object),
  currencyCode: PropTypes.string,
  filterAccounts: PropTypes.arrayOf(PropTypes.string),
  filterCategories: PropTypes.arrayOf(PropTypes.string),
  currencyMode: PropTypes.string,
  // Adds a trailing "Total" column summing each row across the period columns.
  // Only correct when the columns are contiguous and non-overlapping (the
  // By Account / By Period tabs); the Summary tab's columns are arbitrary
  // user-picked comparison ranges that may overlap, so it stays off there.
  showTotalColumn: PropTypes.bool,
};
