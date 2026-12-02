import ManualEntryForm from "../features/Transaction/ManualEntryForm.jsx";
import "./PageLayout.css";
import "./ManualTransactionEntry.css";

/**
 * CR025 — Manual Transaction Entry. Enters a single actual transaction
 * (source='manual', accepted=true) and stays open for rapid sequential entry.
 * The form is shared with the Ledger's Add drawer.
 */
export default function ManualTransactionEntry() {
  return (
    <main className="page-main">
      <div className="mte-container">
        <header className="mte-header">
          <h1 className="mte-header__title">Manual Entry</h1>
          <p className="mte-header__subtitle">
            Add a single actual transaction (saved as <code>source=manual</code>, accepted —
            it won't be swept by a feed refresh). The form stays open for rapid entry.
          </p>
        </header>
        <ManualEntryForm />
      </div>
    </main>
  );
}
