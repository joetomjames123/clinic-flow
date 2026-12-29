import { createFileRoute, Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { CalendarRange, CheckCircle2, Copy, Eye, IndianRupee, Pencil, Printer, Send, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { PaginationFooter } from "@/components/data/pagination-footer";
import { PageHeader } from "@/components/layout/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  BILLING_PERIOD_OPTIONS,
  summarizeBills,
  type BillingPeriod,
} from "@/lib/billing-summary";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useAuth } from "@/lib/auth";
import { hasPermission } from "@/lib/access-control";
import { useRecordPage } from "@/lib/use-record-page";
import { useWorkspaceData, type Bill } from "@/lib/workspace-data";
import { sendWhatsApp, formatBillWhatsAppMessage } from "@/lib/whatsapp";
import { formatInvoiceId, resolveClinicCode, formatBillCopyText, formatBillPrintHtml } from "@/lib/prescription-fields";
import { printDocument } from "@/lib/exporters";

export const Route = createFileRoute("/app/billing/")({ component: BillingPage });

function BillingPage() {
  const { user } = useAuth();
  const { bills: workspaceBills, patients, clinics, getPatient, listBills, updateBill, updateBillNotes, softDeleteBill } = useWorkspaceData();
  const {
    rows: bills,
    total,
    limit,
    offset,
    setOffset,
    isLoading,
    error,
    refresh,
  } = useRecordPage(listBills);
  const [selectedPeriod, setSelectedPeriod] = useState<BillingPeriod>("1m");
  const [allClinicBills, setAllClinicBills] = useState<Bill[] | null>(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState(false);
  const [viewing, setViewing] = useState<Bill | null>(null);
  const [billToTrash, setBillToTrash] = useState<Bill | null>(null);
  const [isDeletingBill, setIsDeletingBill] = useState(false);
  const [payMethod, setPayMethod] = useState("Card");
  const [isRecordingPayment, setIsRecordingPayment] = useState(false);
  const [isEditingNotes, setIsEditingNotes] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const [isSavingNotes, setIsSavingNotes] = useState(false);

  const isClinicAdmin = user?.role === "clinic_admin";
  const canEditNotes = user?.role === "clinic_admin" || user?.role === "receptionist" || user?.role === "super_admin";
  const canWriteBilling = user ? hasPermission(user.role, "billing.write") : false;
  const canDeleteBill = user?.role === "clinic_admin" || user?.role === "super_admin";

  useEffect(() => {
    if (!isClinicAdmin) {
      setAllClinicBills(null);
      return;
    }

    let cancelled = false;
    const loadAllActiveBills = async () => {
      setIsLoadingSummary(true);
      try {
        const collected: Bill[] = [];
        let pageOffset = 0;
        const pageSize = 100;
        let expectedTotal = Infinity;

        while (collected.length < expectedTotal && pageOffset < 5000) {
          const page = await listBills({ limit: pageSize, offset: pageOffset });
          if (cancelled) return;
          collected.push(...page.rows);
          expectedTotal = page.total;
          if (page.rows.length < pageSize) break;
          pageOffset += pageSize;
        }

        if (!cancelled) {
          setAllClinicBills(collected);
        }
      } catch {
        if (!cancelled) {
          setAllClinicBills(null);
        }
      } finally {
        if (!cancelled) {
          setIsLoadingSummary(false);
        }
      }
    };

    void loadAllActiveBills();
    return () => {
      cancelled = true;
    };
  }, [isClinicAdmin, listBills, workspaceBills]);

  const summarySourceBills = allClinicBills ?? workspaceBills;
  const todaySummary = useMemo(
    () => summarizeBills(summarySourceBills, "today"),
    [summarySourceBills],
  );
  const periodSummary = useMemo(
    () => summarizeBills(summarySourceBills, selectedPeriod),
    [summarySourceBills, selectedPeriod],
  );
  const selectedPeriodLabel =
    BILLING_PERIOD_OPTIONS.find((option) => option.value === selectedPeriod)?.label ?? "All Time";

  const copyBillDetails = (bill: Bill) => {
    const clinicCode = resolveClinicCode(bill.clinicId, clinics, user?.clinicId);
    const text = formatBillCopyText({
      ...bill,
      clinicName: user?.clinic,
      clinicCode,
    });
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(
        () => toast.success(`Copied invoice ${formatInvoiceId(bill.id, clinicCode)} details to clipboard`),
        () => toast.error("Could not copy to clipboard"),
      );
    } else {
      toast.info("Clipboard access unavailable");
    }
  };

  const printBillDetails = (bill: Bill) => {
    const clinicCode = resolveClinicCode(bill.clinicId, clinics, user?.clinicId);
    const p = patients.find(pt => pt.id === bill.patientId);
    const html = formatBillPrintHtml({
      ...bill,
      clinicName: user?.clinic,
      clinicCode,
      phone: p?.phone || p?.whatsappPhone,
    });
    printDocument(html, `Invoice ${formatInvoiceId(bill.id, clinicCode)}`);
  };

  const shareBillWhatsApp = async (bill: Bill) => {
    let p = patients.find(pt => pt.id === bill.patientId);
    if (!p?.whatsappPhone) {
      try {
        const fullPatient = await getPatient(bill.patientId);
        if (fullPatient) p = fullPatient;
      } catch {
        // Ignore
      }
    }
    const targetPhone = p?.whatsappPhone?.trim() || "";
    if (!targetPhone) {
      toast.error("WhatsApp number not found");
      return;
    }
    const displayInvoiceId = formatInvoiceId(bill.id, resolveClinicCode(bill.clinicId, clinics, user?.clinicId));
    const msg = formatBillWhatsAppMessage({
      patientName: bill.patient,
      invoiceId: displayInvoiceId,
      clinicName: user?.clinic,
      date: bill.date,
      status: bill.status,
      items: bill.items,
      subtotal: bill.subtotal ?? bill.amount,
      discount: bill.discount ?? 0,
      tax: bill.tax ?? 0,
      amount: bill.amount,
      notes: bill.notes,
    });
    sendWhatsApp(targetPhone, msg);
    toast.success(`Opening WhatsApp chat for ${bill.patient}`);
  };

  const markPaid = async () => {
    if (!viewing) return;
    setIsRecordingPayment(true);
    try {
      await updateBill({ ...viewing, status: "Paid", method: payMethod });
      const billCode = formatInvoiceId(viewing.id, resolveClinicCode(viewing.clinicId, clinics, user?.clinicId));
      toast.success(`Invoice ${billCode} marked paid`);
      setViewing(null);
      await refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Unable to record the payment");
    } finally {
      setIsRecordingPayment(false);
    }
  };

  const handleMoveBillToTrash = async () => {
    if (!billToTrash) return;
    setIsDeletingBill(true);
    try {
      const billId = billToTrash.id;
      const clinicCode = resolveClinicCode(billToTrash.clinicId, clinics, user?.clinicId);
      const invoiceCode = formatInvoiceId(billId, clinicCode);
      await softDeleteBill(billId);
      toast.success(`Invoice ${invoiceCode} moved to Trash`);
      setBillToTrash(null);
      if (viewing?.id === billId) {
        setViewing(null);
      }
      await refresh();
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : "Failed to move bill to Trash");
    } finally {
      setIsDeletingBill(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Billing"
        description="Invoices, payments and reconciliations."
        actions={canWriteBilling ? <Button asChild><Link to="/app/billing/new">Create bill</Link></Button> : null}
      />

      {isClinicAdmin && (
        <div className="mb-6 grid gap-4 lg:grid-cols-3">
          <div className="rounded-2xl border bg-card p-5 shadow-soft flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between gap-3">
                <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                  Today&apos;s Amount
                </div>
                <div className="grid h-9 w-9 place-items-center rounded-xl bg-primary-soft text-primary">
                  <IndianRupee className="h-4 w-4" />
                </div>
              </div>
              <div className="mt-3 font-display text-2xl font-bold tracking-tight tabular-nums">
                INR {todaySummary.totalAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {todaySummary.invoiceCount} {todaySummary.invoiceCount === 1 ? "invoice" : "invoices"} today
              </p>
            </div>
            <div className="mt-4 flex flex-wrap gap-3 border-t pt-3 text-xs">
              <div>
                <span className="text-muted-foreground">Paid: </span>
                <span className="font-semibold text-success tabular-nums">
                  INR {todaySummary.paidAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">Pending: </span>
                <span className="font-semibold tabular-nums">
                  INR {todaySummary.pendingAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </span>
              </div>
            </div>
          </div>

          <div className="lg:col-span-2 rounded-2xl border bg-card p-5 shadow-soft">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <div className="grid h-8 w-8 place-items-center rounded-xl bg-primary-soft text-primary">
                  <CalendarRange className="h-4 w-4" />
                </div>
                <div>
                  <div className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
                    Billing Summary ({selectedPeriodLabel})
                  </div>
                  <div className="text-xs text-muted-foreground">
                    {isLoadingSummary
                      ? "Refreshing billing totals..."
                      : `${periodSummary.invoiceCount} active ${periodSummary.invoiceCount === 1 ? "invoice" : "invoices"}`}
                  </div>
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5" role="group" aria-label="Billing amount period categories">
                {BILLING_PERIOD_OPTIONS.map((option) => (
                  <Button
                    key={option.value}
                    type="button"
                    size="sm"
                    variant={selectedPeriod === option.value ? "default" : "outline"}
                    onClick={() => setSelectedPeriod(option.value)}
                    className={cn(
                      "h-8 rounded-lg px-2.5 text-xs",
                      selectedPeriod === option.value ? "shadow-xs" : "text-muted-foreground",
                    )}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </div>

            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              <div className="rounded-xl bg-muted/40 px-3.5 py-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Total Amount</div>
                <div className="mt-1 font-display text-xl font-bold tabular-nums">
                  INR {periodSummary.totalAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <div className="rounded-xl bg-muted/40 px-3.5 py-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Collected (Paid)</div>
                <div className="mt-1 font-display text-xl font-bold text-success tabular-nums">
                  INR {periodSummary.paidAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
              <div className="rounded-xl bg-muted/40 px-3.5 py-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Pending</div>
                <div className="mt-1 font-display text-xl font-bold tabular-nums">
                  INR {periodSummary.pendingAmount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </div>
              </div>
            </div>

            {periodSummary.categoryTotals.length > 0 && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
                <span className="text-xs font-medium text-muted-foreground">By category:</span>
                {periodSummary.categoryTotals.map((entry) => (
                  <Badge key={entry.category} variant="outline" className="font-normal tabular-nums">
                    {entry.category}: INR {entry.amount.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </Badge>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-2xl border bg-card shadow-soft">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Invoice</TableHead>
              <TableHead>Patient</TableHead>
              <TableHead>Date</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead>Method</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {isLoading && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-muted-foreground">Loading invoices...</TableCell></TableRow>
            )}
            {!isLoading && error && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-destructive">{error}</TableCell></TableRow>
            )}
            {!isLoading && !error && bills.length === 0 && (
              <TableRow><TableCell colSpan={7} className="py-8 text-center text-muted-foreground">No invoices found.</TableCell></TableRow>
            )}
            {bills.map((bill) => (
              <TableRow key={bill.id}>
                <TableCell className="font-mono text-xs font-semibold text-primary">
                  {formatInvoiceId(bill.id, resolveClinicCode(bill.clinicId, clinics, user?.clinicId))}
                </TableCell>
                <TableCell className="font-semibold">{bill.patient}</TableCell>
                <TableCell className="text-muted-foreground">{bill.date}</TableCell>
                <TableCell className="text-right tabular-nums">
                  INR {bill.amount.toFixed(2)}
                </TableCell>
                <TableCell>{bill.method}</TableCell>
                <TableCell>
                  <Badge variant={bill.status === "Paid" ? "secondary" : bill.status === "Overdue" ? "destructive" : "outline"}>
                    {bill.status}
                  </Badge>
                </TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setViewing(bill);
                        setPayMethod(bill.method === "-" ? "Card" : bill.method);
                      }}
                    >
                      <Eye className="mr-1 h-3.5 w-3.5" />
                      View
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => printBillDetails(bill)}
                      title="Print invoice"
                      aria-label={`Print bill ${bill.id}`}
                    >
                      <Printer className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => copyBillDetails(bill)}
                      title="Copy invoice details"
                      aria-label={`Copy bill ${bill.id}`}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => shareBillWhatsApp(bill)}
                      title="Send on WhatsApp"
                      aria-label={`Send bill ${bill.id} on WhatsApp`}
                    >
                      <Send className="h-3.5 w-3.5" />
                    </Button>
                    {canDeleteBill && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => setBillToTrash(bill)}
                        title="Move to Trash"
                        aria-label={`Move bill ${bill.id} to Trash`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <PaginationFooter
          offset={offset}
          limit={limit}
          total={total}
          onOffsetChange={setOffset}
          disabled={isLoading}
        />
      </div>

      <Dialog
        open={Boolean(viewing)}
        onOpenChange={(open) => {
          if (!open) {
            setViewing(null);
            setIsEditingNotes(false);
            setNotesDraft("");
          }
        }}
      >
        <DialogContent className="max-w-2xl sm:max-w-2xl max-h-[90vh] overflow-y-auto overflow-x-hidden">
          <DialogHeader><DialogTitle>Invoice {viewing ? formatInvoiceId(viewing.id, resolveClinicCode(viewing.clinicId, clinics, user?.clinicId)) : ""}</DialogTitle></DialogHeader>
          {viewing && (
            <div className="space-y-4 text-sm">
              <div className="grid grid-cols-2 gap-3">
                <div><div className="text-xs text-muted-foreground">Patient</div><div className="font-semibold">{viewing.patient}</div></div>
                <div><div className="text-xs text-muted-foreground">Date</div><div>{viewing.date}</div></div>
                <div><div className="text-xs text-muted-foreground">Method</div><div>{viewing.method}</div></div>
                <div><div className="text-xs text-muted-foreground">Status</div><Badge variant={viewing.status === "Paid" ? "secondary" : "outline"}>{viewing.status}</Badge></div>
              </div>

              {viewing.items && viewing.items.length > 0 && (
                <div>
                  <div className="mb-1.5 text-xs font-semibold uppercase text-muted-foreground">Line items</div>
                  <div className="rounded-xl border divide-y max-h-56 overflow-y-auto">
                    {viewing.items.map((item, index) => (
                      <div key={`${item.category}-${item.name}-${index}`} className="flex items-center justify-between gap-3 px-3 py-2">
                        <div>
                          <div className="font-medium">{item.name}</div>
                          <div className="text-xs text-muted-foreground">{item.category} · {item.qty} × ₹{item.unit.toFixed(2)}</div>
                        </div>
                        <div className="shrink-0 tabular-nums text-sm">₹{(item.qty * item.unit).toFixed(2)}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="flex justify-between rounded-xl bg-muted/40 px-3 py-2 font-semibold">
                <span>Total</span>
                <span className="tabular-nums">INR {viewing.amount.toFixed(2)}</span>
              </div>

              {/* Notes section with post-creation editing for Clinical Admin & Receptionist */}
              <div className="rounded-xl border p-3 bg-muted/20 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold uppercase text-muted-foreground">Notes / Remarks</div>
                  {canEditNotes && !isEditingNotes && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 text-xs px-2 gap-1 text-primary hover:text-primary"
                      onClick={() => {
                        setNotesDraft(viewing.notes ?? "");
                        setIsEditingNotes(true);
                      }}
                    >
                      <Pencil className="h-3 w-3" />
                      {viewing.notes ? "Edit note" : "Add note"}
                    </Button>
                  )}
                </div>
                {isEditingNotes ? (
                  <div className="space-y-2 pt-1">
                    <Textarea
                      placeholder="Add additional bill notes, remarks or payment adjustments..."
                      value={notesDraft}
                      onChange={(e) => setNotesDraft(e.target.value)}
                      className="text-xs min-h-[70px] resize-none"
                      autoFocus
                    />
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs px-2"
                        disabled={isSavingNotes}
                        onClick={() => {
                          setIsEditingNotes(false);
                          setNotesDraft("");
                        }}
                      >
                        Cancel
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className="h-7 text-xs px-3"
                        disabled={isSavingNotes}
                        onClick={async () => {
                          setIsSavingNotes(true);
                          try {
                            await updateBillNotes(viewing.id, notesDraft);
                            setViewing(prev => prev ? { ...prev, notes: notesDraft.trim() || undefined } : null);
                            setIsEditingNotes(false);
                            toast.success("Bill notes updated successfully");
                          } catch (err: any) {
                            toast.error(err?.message || "Failed to update notes");
                          } finally {
                            setIsSavingNotes(false);
                          }
                        }}
                      >
                        {isSavingNotes ? "Saving..." : "Save note"}
                      </Button>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground whitespace-pre-wrap italic">
                    {viewing.notes ? viewing.notes : "No notes added to this invoice yet."}
                  </p>
                )}
              </div>

              {canWriteBilling && viewing.status !== "Paid" && (
                <div className="space-y-2 rounded-xl border p-3">
                  <div className="text-xs font-semibold uppercase text-muted-foreground">Record payment</div>
                  <Select value={payMethod} onValueChange={setPayMethod}>
                    <SelectTrigger className="h-10"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Card">Card</SelectItem>
                      <SelectItem value="Cash">Cash</SelectItem>
                      <SelectItem value="UPI">UPI</SelectItem>
                      <SelectItem value="Bank transfer">Bank transfer</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
            </div>
          )}
          <DialogFooter className="flex-wrap gap-2 sm:justify-end">
            {viewing && (
              <>
                <Button
                  variant="outline"
                  onClick={() => printBillDetails(viewing)}
                  title="Print invoice"
                >
                  <Printer className="mr-1.5 h-4 w-4" />
                  Print
                </Button>
                <Button
                  variant="outline"
                  onClick={() => copyBillDetails(viewing)}
                  title="Copy invoice details"
                >
                  <Copy className="mr-1.5 h-4 w-4" />
                  Copy
                </Button>
                <Button
                  variant="outline"
                  onClick={() => shareBillWhatsApp(viewing)}
                  title="Send invoice on WhatsApp"
                >
                  <Send className="mr-1.5 h-4 w-4" />
                  Send on WhatsApp
                </Button>
              </>
            )}
            {canWriteBilling && viewing?.status !== "Paid" && (
              <Button onClick={markPaid} disabled={isRecordingPayment}>
                <CheckCircle2 className="mr-1.5 h-4 w-4" />
                {isRecordingPayment ? "Recording..." : "Mark as paid"}
              </Button>
            )}
            {canDeleteBill && viewing && (
              <Button
                variant="outline"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30"
                onClick={() => setBillToTrash(viewing)}
                title="Move invoice to Trash"
              >
                <Trash2 className="mr-1.5 h-4 w-4" />
                Move to Trash
              </Button>
            )}
            <Button
              variant="outline"
              onClick={() => {
                setViewing(null);
                setIsEditingNotes(false);
              }}
            >
              Close
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Confirmation Dialog to Move Bill to Trash */}
      <Dialog
        open={Boolean(billToTrash)}
        onOpenChange={(open) => {
          if (!open && !isDeletingBill) {
            setBillToTrash(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <Trash2 className="h-5 w-5 text-destructive" />
              Move Invoice to Trash?
            </DialogTitle>
            <DialogDescription className="space-y-2 pt-2 text-left">
              <p>
                Are you sure you want to move invoice{" "}
                <span className="font-mono font-semibold text-foreground">
                  {billToTrash ? formatInvoiceId(billToTrash.id, resolveClinicCode(billToTrash.clinicId, clinics, user?.clinicId)) : ""}
                </span>{" "}
                for patient <span className="font-semibold text-foreground">{billToTrash?.patient}</span> to the Trash?
              </p>
              <p className="text-xs text-muted-foreground">
                It will be safely retained in the Trash bin for 60 days before auto-purging. Clinical Admins can restore it anytime.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              variant="outline"
              onClick={() => setBillToTrash(null)}
              disabled={isDeletingBill}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={handleMoveBillToTrash}
              disabled={isDeletingBill}
            >
              {isDeletingBill ? "Moving..." : "Move to Trash"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
