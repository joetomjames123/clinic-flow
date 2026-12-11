import { createFileRoute, Link } from "@tanstack/react-router";
import { useState, useMemo, useEffect } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { useAuth } from "@/lib/auth";
import {
  useWorkspaceData,
  type Clinic,
  type StaffMember,
  type Patient,
  type Bill,
  type Prescription,
  getStaffMemberKey,
  getTrashRetentionStatus,
  isEligibleForPermanentDelete,
  resolveSelectedStaffTargets,
  toggleStaffSelectionKey,
} from "@/lib/workspace-data";
import {
  resolveClinicCode,
  formatClinicEntityId,
  formatPatientId,
  formatInvoiceId,
  formatPrescriptionId,
  resolvePrescriptionDetails,
} from "@/lib/prescription-fields";
import {
  Trash2,
  RotateCcw,
  ArrowLeft,
  AlertTriangle,
  ShieldAlert,
  CheckSquare,
  Building2,
  Users,
  UsersRound,
  Receipt,
  FileText,
  Info,
  Lock,
  Clock,
} from "lucide-react";
import { toast } from "sonner";

export const Route = createFileRoute("/app/clinics/bin")({ component: TrashBinPage });

const roleLabels: Record<string, string> = {
  super_admin: "Super Admin",
  clinic_admin: "Clinical Admin",
  doctor: "Doctor",
  receptionist: "Receptionist",
};

function getDaysRemaining(deletedAt?: string): number {
  if (!deletedAt) return 60;
  const deletedDate = new Date(deletedAt).getTime();
  const now = Date.now();
  const daysOld = Math.floor((now - deletedDate) / (1000 * 60 * 60 * 24));
  return Math.max(0, 60 - daysOld);
}

function TrashBinPage() {
  const { user } = useAuth();
  const {
    clinics,
    binClinics,
    restoreClinic,
    permanentlyDeleteClinic,
    bulkRestoreClinics,
    bulkPermanentlyDeleteClinics,
    emptyTrash,
    binStaffMembers,
    restoreStaff,
    permanentlyDeleteStaff,
    bulkRestoreStaff,
    bulkPermanentlyDeleteStaff,
    binPatients,
    restorePatient,
    permanentlyDeletePatient,
    bulkRestorePatients,
    bulkPermanentlyDeletePatients,
    binBills,
    restoreBill,
    permanentlyDeleteBill,
    bulkRestoreBills,
    bulkPermanentlyDeleteBills,
    binPrescriptions,
    restorePrescription,
    permanentlyDeletePrescription,
    bulkRestorePrescriptions,
    bulkPermanentlyDeletePrescriptions,
  } = useWorkspaceData();

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [selectedUserIds, setSelectedUserIds] = useState<Set<string>>(new Set());
  const [selectedPatientIds, setSelectedPatientIds] = useState<Set<string>>(new Set());
  const [selectedBillIds, setSelectedBillIds] = useState<Set<string>>(new Set());
  const [restoreTarget, setRestoreTarget] = useState<Clinic | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Clinic | null>(null);
  const [restoreUserTarget, setRestoreUserTarget] = useState<StaffMember | null>(null);
  const [deleteUserTarget, setDeleteUserTarget] = useState<StaffMember | null>(null);
  const [restorePatientTarget, setRestorePatientTarget] = useState<Patient | null>(null);
  const [deletePatientTarget, setDeletePatientTarget] = useState<Patient | null>(null);
  const [restoreBillTarget, setRestoreBillTarget] = useState<Bill | null>(null);
  const [deleteBillTarget, setDeleteBillTarget] = useState<Bill | null>(null);
  const [selectedPrescriptionIds, setSelectedPrescriptionIds] = useState<Set<string>>(new Set());
  const [restorePrescriptionTarget, setRestorePrescriptionTarget] = useState<Prescription | null>(null);
  const [deletePrescriptionTarget, setDeletePrescriptionTarget] = useState<Prescription | null>(null);

  const [showEmptyTrashDialog, setShowEmptyTrashDialog] = useState(false);
  const [showBulkDeleteDialog, setShowBulkDeleteDialog] = useState(false);
  const [showBulkRestoreDialog, setShowBulkRestoreDialog] = useState(false);
  const [showBulkRestoreUsersDialog, setShowBulkRestoreUsersDialog] = useState(false);
  const [showBulkDeleteUsersDialog, setShowBulkDeleteUsersDialog] = useState(false);
  const [showBulkRestorePatientsDialog, setShowBulkRestorePatientsDialog] = useState(false);
  const [showBulkDeletePatientsDialog, setShowBulkDeletePatientsDialog] = useState(false);
  const [showBulkRestoreBillsDialog, setShowBulkRestoreBillsDialog] = useState(false);
  const [showBulkDeleteBillsDialog, setShowBulkDeleteBillsDialog] = useState(false);
  const [showBulkRestorePrescriptionsDialog, setShowBulkRestorePrescriptionsDialog] = useState(false);
  const [showBulkDeletePrescriptionsDialog, setShowBulkDeletePrescriptionsDialog] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);

  const isSuperAdmin = user?.role === "super_admin";
  const isClinicAdmin = user?.role === "clinic_admin";
  const canAccessTrash = isSuperAdmin || isClinicAdmin;

  const [currentTab, setCurrentTab] = useState(isSuperAdmin ? "clinics" : "users");

  useEffect(() => {
    if (!isSuperAdmin && currentTab === "clinics") {
      setCurrentTab("users");
    }
  }, [isSuperAdmin, currentTab]);

  const visibleStaffMembers = useMemo(() => {
    if (isSuperAdmin) return binStaffMembers;
    const userClinicObj = clinics.find(
      (c) =>
        (user?.clinicId && (c.id === user.clinicId || c.shortId === user.clinicId)) ||
        (user?.clinic && c.name?.toLowerCase() === user.clinic.toLowerCase())
    );
    const userClinicIds = new Set<string>();
    if (user?.clinicId) userClinicIds.add(user.clinicId);
    if (userClinicObj?.id) userClinicIds.add(userClinicObj.id);
    if (userClinicObj?.shortId) userClinicIds.add(userClinicObj.shortId);

    return binStaffMembers.filter(
      (m) =>
        m.role !== "super_admin" &&
        (
          !userClinicIds.size ||
          !m.clinicId ||
          userClinicIds.has(m.clinicId) ||
          (m.previousClinicId && userClinicIds.has(m.previousClinicId))
        )
    );
  }, [binStaffMembers, isSuperAdmin, user?.clinicId, user?.clinic, clinics]);

  const visiblePatients = useMemo(() => {
    if (isSuperAdmin) return binPatients;
    return binPatients.filter(
      (p) => !p.clinicId || !user?.clinicId || p.clinicId === user.clinicId
    );
  }, [binPatients, isSuperAdmin, user?.clinicId]);

  const visibleBills = useMemo(() => {
    if (isSuperAdmin) return binBills;
    return binBills.filter(
      (b) => !b.clinicId || !user?.clinicId || b.clinicId === user.clinicId
    );
  }, [binBills, isSuperAdmin, user?.clinicId]);

  const visiblePrescriptions = useMemo(() => {
    if (isSuperAdmin) return binPrescriptions;
    return binPrescriptions.filter(
      (rx) => !rx.clinicId || !user?.clinicId || rx.clinicId === user.clinicId
    );
  }, [binPrescriptions, isSuperAdmin, user]);

  // 10-Day Hold eligibility counts & selection lock checks
  const eligibleClinicsCount = useMemo(
    () => binClinics.filter((c) => isEligibleForPermanentDelete(c.deletedAt)).length,
    [binClinics]
  );
  const selectedLockedClinicsCount = useMemo(
    () =>
      binClinics.filter(
        (c) => selectedIds.has(c.id) && !isEligibleForPermanentDelete(c.deletedAt)
      ).length,
    [binClinics, selectedIds]
  );

  const eligibleStaffCount = useMemo(
    () => visibleStaffMembers.filter((m) => isEligibleForPermanentDelete(m.deletedAt)).length,
    [visibleStaffMembers]
  );
  const selectedLockedStaffCount = useMemo(
    () =>
      visibleStaffMembers.filter(
        (m) =>
          selectedUserIds.has(getStaffMemberKey(m)) &&
          !isEligibleForPermanentDelete(m.deletedAt)
      ).length,
    [visibleStaffMembers, selectedUserIds]
  );

  const eligiblePatientsCount = useMemo(
    () => visiblePatients.filter((p) => isEligibleForPermanentDelete(p.deletedAt)).length,
    [visiblePatients]
  );
  const selectedLockedPatientsCount = useMemo(
    () =>
      visiblePatients.filter(
        (p) => selectedPatientIds.has(p.id) && !isEligibleForPermanentDelete(p.deletedAt)
      ).length,
    [visiblePatients, selectedPatientIds]
  );

  const eligibleBillsCount = useMemo(
    () => visibleBills.filter((b) => isEligibleForPermanentDelete(b.deletedAt)).length,
    [visibleBills]
  );
  const selectedLockedBillsCount = useMemo(
    () =>
      visibleBills.filter(
        (b) => selectedBillIds.has(b.id) && !isEligibleForPermanentDelete(b.deletedAt)
      ).length,
    [visibleBills, selectedBillIds]
  );

  const eligiblePrescriptionsCount = useMemo(
    () =>
      visiblePrescriptions.filter((rx) => isEligibleForPermanentDelete(rx.deletedAt)).length,
    [visiblePrescriptions]
  );
  const selectedLockedPrescriptionsCount = useMemo(
    () =>
      visiblePrescriptions.filter(
        (rx) =>
          selectedPrescriptionIds.has(rx.id) && !isEligibleForPermanentDelete(rx.deletedAt)
      ).length,
    [visiblePrescriptions, selectedPrescriptionIds]
  );

  if (!canAccessTrash) {
    return (
      <div className="flex flex-col items-center justify-center p-12 text-center">
        <ShieldAlert className="h-12 w-12 text-destructive mb-4" />
        <h2 className="text-xl font-bold">Access Denied</h2>
        <p className="text-muted-foreground mt-1 mb-4">
          The Trash is accessible to Super Administrators and Clinical Administrators only.
        </p>
        <Button asChild variant="outline">
          <Link to="/app">Return to Dashboard</Link>
        </Button>
      </div>
    );
  }

  const allSelected = binClinics.length > 0 && binClinics.every((c) => selectedIds.has(c.id));
  const someSelected = binClinics.some((c) => selectedIds.has(c.id));

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(binClinics.map((c) => c.id)));
    }
  };

  const toggleSelectOne = (id: string) => {
    const next = new Set(selectedIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setSelectedIds(next);
  };

  const handleRestore = async () => {
    if (!restoreTarget) return;
    setIsProcessing(true);
    try {
      await restoreClinic(restoreTarget.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(restoreTarget.id);
        return next;
      });
      toast.success(`${restoreTarget.name} has been restored successfully`);
      setRestoreTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore clinic");
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePermanentDelete = async () => {
    if (!deleteTarget) return;
    setIsProcessing(true);
    try {
      await permanentlyDeleteClinic(deleteTarget.id);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(deleteTarget.id);
        return next;
      });
      toast.success(`${deleteTarget.name} and all associated users permanently deleted`);
      setDeleteTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to permanently delete clinic");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleEmptyTrash = async () => {
    if (binClinics.length === 0) return;
    setIsProcessing(true);
    try {
      await emptyTrash();
      toast.success("Trash emptied. All clinics and associated users permanently removed.");
      setSelectedIds(new Set());
      setShowEmptyTrashDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to empty trash");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkPermanentDelete = async () => {
    if (selectedIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedIds);
      await bulkPermanentlyDeleteClinics(ids);
      toast.success(`Permanently deleted ${ids.length} clinic${ids.length === 1 ? "" : "s"} and all associated users`);
      setSelectedIds(new Set());
      setShowBulkDeleteDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete selected clinics");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkRestore = async () => {
    if (selectedIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedIds);
      await bulkRestoreClinics(ids);
      toast.success(`Restored ${ids.length} clinic${ids.length === 1 ? "" : "s"} successfully`);
      setSelectedIds(new Set());
      setShowBulkRestoreDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore selected clinics");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRestoreUser = async () => {
    if (!restoreUserTarget) return;
    setIsProcessing(true);
    try {
      await restoreStaff(restoreUserTarget.id, {
        role: restoreUserTarget.role,
        clinicId: restoreUserTarget.clinicId ?? restoreUserTarget.previousClinicId,
        previousClinicId: restoreUserTarget.previousClinicId,
        email: restoreUserTarget.email,
      });
      const restoreKey = getStaffMemberKey(restoreUserTarget);
      setSelectedUserIds((prev) => {
        const next = new Set(prev);
        next.delete(restoreKey);
        return next;
      });
      toast.success(`${restoreUserTarget.name} (${roleLabels[restoreUserTarget.role] || restoreUserTarget.role}) has been restored successfully`);
      setRestoreUserTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore user");
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePermanentDeleteUser = async () => {
    if (!deleteUserTarget) return;
    setIsProcessing(true);
    try {
      await permanentlyDeleteStaff(deleteUserTarget.id, {
        role: deleteUserTarget.role,
        clinicId: deleteUserTarget.clinicId ?? deleteUserTarget.previousClinicId,
        previousClinicId: deleteUserTarget.previousClinicId,
        email: deleteUserTarget.email,
      });
      const deletedKey = getStaffMemberKey(deleteUserTarget);
      setSelectedUserIds((prev) => {
        const next = new Set(prev);
        next.delete(deletedKey);
        return next;
      });
      toast.success(`${deleteUserTarget.name} (${roleLabels[deleteUserTarget.role] || deleteUserTarget.role}) has been permanently deleted`);
      setDeleteUserTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to permanently delete user");
    } finally {
      setIsProcessing(false);
    }
  };

  const allUsersSelected =
    visibleStaffMembers.length > 0 && visibleStaffMembers.every((m) => selectedUserIds.has(getStaffMemberKey(m)));
  const someUsersSelected =
    visibleStaffMembers.some((m) => selectedUserIds.has(getStaffMemberKey(m)));

  const toggleSelectAllUsers = () => {
    if (allUsersSelected) {
      setSelectedUserIds(new Set());
    } else {
      setSelectedUserIds(new Set(visibleStaffMembers.map((m) => getStaffMemberKey(m))));
    }
  };

  const toggleSelectOneUser = (memberKey: string) => {
    setSelectedUserIds((prev) => toggleStaffSelectionKey(prev, memberKey));
  };

  const handleBulkRestoreUsers = async () => {
    if (selectedUserIds.size === 0) return;
    setIsProcessing(true);
    try {
      const targets = resolveSelectedStaffTargets(visibleStaffMembers, selectedUserIds);
      if (targets.length === 0) return;
      await bulkRestoreStaff(targets);
      toast.success(`Restored ${targets.length} user role${targets.length === 1 ? "" : "s"} successfully`);
      setSelectedUserIds(new Set());
      setShowBulkRestoreUsersDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore selected users");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkPermanentDeleteUsers = async () => {
    if (selectedUserIds.size === 0) return;
    setIsProcessing(true);
    try {
      const targets = resolveSelectedStaffTargets(visibleStaffMembers, selectedUserIds);
      if (targets.length === 0) return;
      await bulkPermanentlyDeleteStaff(targets);
      toast.success(`Permanently deleted ${targets.length} user role${targets.length === 1 ? "" : "s"}`);
      setSelectedUserIds(new Set());
      setShowBulkDeleteUsersDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete selected users");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRestorePatient = async () => {
    if (!restorePatientTarget) return;
    setIsProcessing(true);
    try {
      await restorePatient(restorePatientTarget.id);
      setSelectedPatientIds((prev) => {
        const next = new Set(prev);
        next.delete(restorePatientTarget.id);
        return next;
      });
      toast.success(`${restorePatientTarget.name} has been restored successfully`);
      setRestorePatientTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore patient");
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePermanentDeletePatient = async () => {
    if (!deletePatientTarget) return;
    setIsProcessing(true);
    try {
      await permanentlyDeletePatient(deletePatientTarget.id);
      setSelectedPatientIds((prev) => {
        const next = new Set(prev);
        next.delete(deletePatientTarget.id);
        return next;
      });
      toast.success(`${deletePatientTarget.name} has been permanently deleted`);
      setDeletePatientTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to permanently delete patient");
    } finally {
      setIsProcessing(false);
    }
  };

  const allPatientsSelected =
    visiblePatients.length > 0 && visiblePatients.every((p) => selectedPatientIds.has(p.id));
  const somePatientsSelected =
    visiblePatients.some((p) => selectedPatientIds.has(p.id));

  const toggleSelectAllPatients = () => {
    if (allPatientsSelected) {
      setSelectedPatientIds(new Set());
    } else {
      setSelectedPatientIds(new Set(visiblePatients.map((p) => p.id)));
    }
  };

  const toggleSelectOnePatient = (id: string) => {
    const next = new Set(selectedPatientIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setSelectedPatientIds(next);
  };

  const handleBulkRestorePatients = async () => {
    if (selectedPatientIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedPatientIds);
      await bulkRestorePatients(ids);
      toast.success(`Restored ${ids.length} patient${ids.length === 1 ? "" : "s"} successfully`);
      setSelectedPatientIds(new Set());
      setShowBulkRestorePatientsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore selected patients");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkPermanentDeletePatients = async () => {
    if (selectedPatientIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedPatientIds);
      await bulkPermanentlyDeletePatients(ids);
      toast.success(`Permanently deleted ${ids.length} patient${ids.length === 1 ? "" : "s"}`);
      setSelectedPatientIds(new Set());
      setShowBulkDeletePatientsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete selected patients");
    } finally {
      setIsProcessing(false);
    }
  };

  const allBillsSelected = visibleBills.length > 0 && visibleBills.every((b) => selectedBillIds.has(b.id));
  const someBillsSelected = visibleBills.some((b) => selectedBillIds.has(b.id));

  const toggleSelectAllBills = () => {
    if (allBillsSelected) {
      setSelectedBillIds(new Set());
    } else {
      setSelectedBillIds(new Set(visibleBills.map((b) => b.id)));
    }
  };

  const toggleSelectOneBill = (id: string) => {
    const next = new Set(selectedBillIds);
    if (next.has(id)) {
      next.delete(id);
    } else {
      next.add(id);
    }
    setSelectedBillIds(next);
  };

  const handleRestoreBill = async () => {
    if (!restoreBillTarget) return;
    setIsProcessing(true);
    try {
      await restoreBill(restoreBillTarget.id);
      setSelectedBillIds((prev) => {
        const next = new Set(prev);
        next.delete(restoreBillTarget.id);
        return next;
      });
      const bClinicCode = resolveClinicCode(restoreBillTarget.clinicId, [...clinics, ...binClinics]);
      toast.success(`Invoice ${formatInvoiceId(restoreBillTarget.id, bClinicCode)} has been restored to active billing`);
      setRestoreBillTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore bill");
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePermanentDeleteBill = async () => {
    if (!deleteBillTarget) return;
    setIsProcessing(true);
    try {
      await permanentlyDeleteBill(deleteBillTarget.id);
      setSelectedBillIds((prev) => {
        const next = new Set(prev);
        next.delete(deleteBillTarget.id);
        return next;
      });
      const bClinicCode = resolveClinicCode(deleteBillTarget.clinicId, [...clinics, ...binClinics]);
      toast.success(`Invoice ${formatInvoiceId(deleteBillTarget.id, bClinicCode)} has been permanently deleted`);
      setDeleteBillTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to permanently delete bill");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkRestoreBills = async () => {
    if (selectedBillIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedBillIds);
      await bulkRestoreBills(ids);
      toast.success(`Restored ${ids.length} invoice${ids.length === 1 ? "" : "s"} successfully`);
      setSelectedBillIds(new Set());
      setShowBulkRestoreBillsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore selected bills");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkPermanentDeleteBills = async () => {
    if (selectedBillIds.size === 0) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedBillIds);
      await bulkPermanentlyDeleteBills(ids);
      toast.success(`Permanently deleted ${ids.length} invoice${ids.length === 1 ? "" : "s"}`);
      setSelectedBillIds(new Set());
      setShowBulkDeleteBillsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete selected bills");
    } finally {
      setIsProcessing(false);
    }
  };

  // --- Prescription Bin Handlers (Clinical Admin Only) ---
  const isAllPrescriptionsSelected =
    visiblePrescriptions.length > 0 &&
    visiblePrescriptions.every((rx) => selectedPrescriptionIds.has(rx.id));

  const toggleSelectAllPrescriptions = () => {
    if (isAllPrescriptionsSelected) {
      setSelectedPrescriptionIds(new Set());
    } else {
      setSelectedPrescriptionIds(new Set(visiblePrescriptions.map((rx) => rx.id)));
    }
  };

  const toggleSelectPrescription = (id: string) => {
    setSelectedPrescriptionIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleRestorePrescription = async () => {
    if (!restorePrescriptionTarget || !isClinicAdmin) return;
    setIsProcessing(true);
    try {
      await restorePrescription(restorePrescriptionTarget.id);
      setSelectedPrescriptionIds((prev) => {
        const next = new Set(prev);
        next.delete(restorePrescriptionTarget.id);
        return next;
      });
      const rxClinicCode = resolveClinicCode(restorePrescriptionTarget.clinicId, [...clinics, ...binClinics]);
      toast.success(`Prescription ${formatPrescriptionId(restorePrescriptionTarget.id, rxClinicCode)} has been restored`);
      setRestorePrescriptionTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore prescription");
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePermanentDeletePrescription = async () => {
    if (!deletePrescriptionTarget || !isClinicAdmin) return;
    setIsProcessing(true);
    try {
      await permanentlyDeletePrescription(deletePrescriptionTarget.id);
      setSelectedPrescriptionIds((prev) => {
        const next = new Set(prev);
        next.delete(deletePrescriptionTarget.id);
        return next;
      });
      const rxClinicCode = resolveClinicCode(deletePrescriptionTarget.clinicId, [...clinics, ...binClinics]);
      toast.success(`Prescription ${formatPrescriptionId(deletePrescriptionTarget.id, rxClinicCode)} has been permanently deleted`);
      setDeletePrescriptionTarget(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to permanently delete prescription");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkRestorePrescriptions = async () => {
    if (selectedPrescriptionIds.size === 0 || !isClinicAdmin) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedPrescriptionIds);
      await bulkRestorePrescriptions(ids);
      toast.success(`Restored ${ids.length} prescription${ids.length === 1 ? "" : "s"} successfully`);
      setSelectedPrescriptionIds(new Set());
      setShowBulkRestorePrescriptionsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to restore selected prescriptions");
    } finally {
      setIsProcessing(false);
    }
  };

  const handleBulkPermanentDeletePrescriptions = async () => {
    if (selectedPrescriptionIds.size === 0 || !isClinicAdmin) return;
    setIsProcessing(true);
    try {
      const ids = Array.from(selectedPrescriptionIds);
      await bulkPermanentlyDeletePrescriptions(ids);
      toast.success(`Permanently deleted ${ids.length} prescription${ids.length === 1 ? "" : "s"}`);
      setSelectedPrescriptionIds(new Set());
      setShowBulkDeletePrescriptionsDialog(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Failed to delete selected prescriptions");
    } finally {
      setIsProcessing(false);
    }
  };

  return (
    <>
      <PageHeader
        title="Trash"
        description="Manage soft-deleted clinics, users, patients, bills, and prescriptions. Items are protected for 10 days and automatically purged after 60 days."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" asChild>
              <Link to={isSuperAdmin ? "/app/clinics" : "/app/users"}>
                <ArrowLeft className="mr-1.5 h-4 w-4" /> {isSuperAdmin ? "Back to Clinics" : "Back to Users"}
              </Link>
            </Button>
            {isSuperAdmin && binClinics.length > 0 && (
              <Button
                variant="destructive"
                onClick={() => setShowEmptyTrashDialog(true)}
                disabled={eligibleClinicsCount === 0}
                title={
                  eligibleClinicsCount === 0
                    ? "All trashed clinics are protected by the 10-Day Hold and cannot be permanently deleted yet."
                    : `Permanently delete ${eligibleClinicsCount} eligible clinic${eligibleClinicsCount === 1 ? "" : "s"}`
                }
                className="gap-1.5"
              >
                {eligibleClinicsCount === 0 ? <Lock className="h-4 w-4" /> : <Trash2 className="h-4 w-4" />}
                Empty Trash ({eligibleClinicsCount > 0 ? eligibleClinicsCount : `${binClinics.length} locked`})
              </Button>
            )}
          </div>
        }
      />

      {/* Retention Period & Safety Lock Policy Banner */}
      <div className="rounded-2xl border border-primary/20 bg-primary/5 p-4 text-sm text-foreground space-y-2">
        <div className="flex items-center gap-2 font-semibold text-primary">
          <Info className="h-4 w-4 shrink-0" />
          <span>Trash Retention Period & Deletion Guidelines</span>
        </div>
        <div className="grid gap-2 sm:grid-cols-3 text-xs text-muted-foreground">
          <div className="flex items-start gap-2 bg-background/60 p-2.5 rounded-xl border border-border/50">
            <Lock className="h-4 w-4 text-amber-600 shrink-0 mt-0.5" />
            <div>
              <strong className="text-foreground block font-medium">10-Day Safety Lock</strong>
              Items must remain in Trash for at least 10 days before permanent deletion is permitted.
            </div>
          </div>
          <div className="flex items-start gap-2 bg-background/60 p-2.5 rounded-xl border border-border/50">
            <Clock className="h-4 w-4 text-primary shrink-0 mt-0.5" />
            <div>
              <strong className="text-foreground block font-medium">60-Day Automatic Purge</strong>
              Any item remaining in Trash will be automatically and permanently deleted after 60 days.
            </div>
          </div>
          <div className="flex items-start gap-2 bg-background/60 p-2.5 rounded-xl border border-border/50">
            <RotateCcw className="h-4 w-4 text-emerald-600 shrink-0 mt-0.5" />
            <div>
              <strong className="text-foreground block font-medium">Immediate Restoration</strong>
              Restore any clinic, user, patient, bill, or prescription back to active operations at any point before deletion.
            </div>
          </div>
        </div>
      </div>

      <Tabs defaultValue="clinics" value={currentTab} onValueChange={setCurrentTab} className="w-full space-y-6">
        <TabsList className={`grid w-full ${isSuperAdmin ? "max-w-2xl grid-cols-5" : "max-w-xl grid-cols-4"}`}>
          {isSuperAdmin && (
            <TabsTrigger value="clinics" className="gap-2">
              <Building2 className="h-4 w-4" />
              <span>Clinics</span>
              <Badge variant="secondary" className="ml-1 h-5 px-1.5 text-xs">
                {binClinics.length}
              </Badge>
            </TabsTrigger>
          )}
          <TabsTrigger value="users" className="gap-2">
            <Users className="h-4 w-4" />
            <span>Users</span>
            <Badge variant="secondary" className="ml-1 h-5 px-1.5 text-xs">
              {visibleStaffMembers.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="patients" className="gap-2">
            <UsersRound className="h-4 w-4" />
            <span>Patients</span>
            <Badge variant="secondary" className="ml-1 h-5 px-1.5 text-xs">
              {visiblePatients.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="bills" className="gap-2">
            <Receipt className="h-4 w-4" />
            <span>Bills</span>
            <Badge variant="secondary" className="ml-1 h-5 px-1.5 text-xs">
              {visibleBills.length}
            </Badge>
          </TabsTrigger>
          <TabsTrigger value="prescriptions" className="gap-2">
            <FileText className="h-4 w-4" />
            <span>Prescriptions</span>
            <Badge variant="secondary" className="ml-1 h-5 px-1.5 text-xs">
              {visiblePrescriptions.length}
            </Badge>
          </TabsTrigger>
        </TabsList>

        {/* CLINICS TAB */}
        {isSuperAdmin && (
          <TabsContent value="clinics" className="space-y-4">
          <div className="rounded-2xl border bg-card shadow-soft">
            <div className="flex items-center justify-between border-b p-4 text-sm font-medium text-muted-foreground">
              <div className="flex items-center gap-2">
                <Trash2 className="h-4 w-4 text-destructive" />
                <span>{binClinics.length} deleted clinic{binClinics.length === 1 ? "" : "s"} in Trash</span>
              </div>
              {binClinics.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30 gap-1.5"
                  disabled={eligibleClinicsCount === 0}
                  title={
                    eligibleClinicsCount === 0
                      ? "10-Day Hold active: all trashed clinics are protected for 10 days before permanent deletion."
                      : `Permanently delete ${eligibleClinicsCount} eligible clinic${eligibleClinicsCount === 1 ? "" : "s"}`
                  }
                  onClick={() => setShowEmptyTrashDialog(true)}
                >
                  {eligibleClinicsCount === 0 && <Lock className="h-3.5 w-3.5" />}
                  Delete All from Trash
                </Button>
              )}
            </div>

            {/* Bulk Selection Actions Toolbar */}
            {selectedIds.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-3 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <CheckSquare className="h-4 w-4 text-destructive" />
                  <span>{selectedIds.size} clinic{selectedIds.size === 1 ? "" : "s"} selected</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedIds(new Set())}
                  >
                    Clear selection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setShowBulkRestoreDialog(true)}
                    className="text-emerald-700 hover:text-emerald-800 hover:bg-emerald-50 border-emerald-300"
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
                    Restore Selected ({selectedIds.size})
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowBulkDeleteDialog(true)}
                    disabled={isProcessing || selectedLockedClinicsCount > 0}
                    title={
                      selectedLockedClinicsCount > 0
                        ? `10-Day Hold active on ${selectedLockedClinicsCount} selected clinic${selectedLockedClinicsCount === 1 ? "" : "s"}`
                        : undefined
                    }
                    className="gap-1.5"
                  >
                    {selectedLockedClinicsCount > 0 ? <Lock className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                    Delete Selected Permanently ({selectedIds.size})
                  </Button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12 text-center">
                      <input
                        type="checkbox"
                        aria-label="Select all clinics in trash"
                        checked={allSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = !allSelected && someSelected;
                        }}
                        onChange={toggleSelectAll}
                        disabled={binClinics.length === 0}
                        className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                      />
                    </TableHead>
                    <TableHead>Clinic Name</TableHead>
                    <TableHead>Clinic ID</TableHead>
                    <TableHead>Deleted Date</TableHead>
                    <TableHead>Deleted By</TableHead>
                    <TableHead>Deletion Period / Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {binClinics.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="h-32 text-center text-muted-foreground">
                        The Trash is empty. No deleted clinics found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    binClinics.map((c) => {
                      const retention = getTrashRetentionStatus(c.deletedAt);
                      const deletedFormatted = c.deletedAt
                        ? new Date(c.deletedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently";

                      return (
                        <TableRow key={c.id} className={selectedIds.has(c.id) ? "bg-muted/40" : undefined}>
                          <TableCell className="w-12 text-center">
                            <input
                              type="checkbox"
                              aria-label={`Select ${c.name}`}
                              checked={selectedIds.has(c.id)}
                              onChange={() => toggleSelectOne(c.id)}
                              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="grid h-9 w-9 place-items-center rounded-xl bg-muted text-muted-foreground text-xs font-bold">
                                {c.name.split(" ").map((n) => n[0]).slice(0, 2).join("")}
                              </div>
                              <div className="min-w-0">
                                <div className="font-semibold line-through text-muted-foreground">{c.name}</div>
                                <div className="text-xs text-muted-foreground">{c.city}</div>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            {resolveClinicCode(c.shortId || c.id, [...clinics, ...binClinics])}
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums text-sm">
                            {deletedFormatted}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {c.deletedBy || "Super Admin"}
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              {!retention.canPermanentlyDelete ? (
                                <Badge variant="outline" className="border-amber-500/40 text-amber-700 bg-amber-500/10 font-medium text-[11px] gap-1">
                                  <Lock className="h-3 w-3" />
                                  10-Day Hold ({retention.daysUntilEligible}d left)
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 bg-emerald-500/10 font-medium text-[11px] gap-1">
                                  Eligible for permanent deletion
                                </Badge>
                              )}
                              <div className="text-[11px] text-muted-foreground tabular-nums">
                                Auto-purges in {retention.daysUntilPurge} days
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setRestoreTarget(c)}
                                title={`Restore ${c.name}`}
                              >
                                <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                Restore
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                disabled={!retention.canPermanentlyDelete}
                                onClick={() => setDeleteTarget(c)}
                                title={
                                  retention.canPermanentlyDelete
                                    ? `Permanently Delete ${c.name}`
                                    : `10-Day Hold active: ${retention.daysUntilEligible} day(s) left before permanent deletion`
                                }
                              >
                                {!retention.canPermanentlyDelete ? (
                                  <Lock className="mr-1.5 h-3.5 w-3.5" />
                                ) : (
                                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                Delete Permanently
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </TabsContent>
        )}

        {/* USERS TAB */}
        <TabsContent value="users" className="space-y-4">
          <div className="rounded-2xl border bg-card shadow-soft">
            <div className="flex items-center justify-between border-b p-4 text-sm font-medium text-muted-foreground">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-destructive" />
                <span>{visibleStaffMembers.length} deleted user{visibleStaffMembers.length === 1 ? "" : "s"} in Trash</span>
              </div>
              {visibleStaffMembers.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30 gap-1.5"
                  disabled={eligibleStaffCount === 0}
                  title={
                    eligibleStaffCount === 0
                      ? "10-Day Hold active: all trashed users are protected for 10 days before permanent deletion."
                      : `Select ${eligibleStaffCount} eligible user${eligibleStaffCount === 1 ? "" : "s"} for permanent deletion`
                  }
                  onClick={() => {
                    setSelectedUserIds(
                      new Set(
                        visibleStaffMembers
                          .filter((m) => isEligibleForPermanentDelete(m.deletedAt))
                          .map((m) => getStaffMemberKey(m))
                      )
                    );
                    setShowBulkDeleteUsersDialog(true);
                  }}
                >
                  {eligibleStaffCount === 0 && <Lock className="h-3.5 w-3.5" />}
                  Delete All Users from Trash
                </Button>
              )}
            </div>

            {/* Bulk Selection Toolbar for Users */}
            {selectedUserIds.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-3 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <CheckSquare className="h-4 w-4 text-destructive" />
                  <span>{selectedUserIds.size} user{selectedUserIds.size === 1 ? "" : "s"} selected in Trash</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedUserIds(new Set())}
                    disabled={isProcessing}
                  >
                    Clear selection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setShowBulkRestoreUsersDialog(true)}
                    disabled={isProcessing}
                    className="gap-1.5 border-emerald-600/30 text-emerald-700 hover:bg-emerald-50 dark:text-emerald-400 dark:hover:bg-emerald-950/40"
                  >
                    <RotateCcw className="h-3.5 w-3.5 text-emerald-600" />
                    Restore Selected ({selectedUserIds.size})
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowBulkDeleteUsersDialog(true)}
                    disabled={isProcessing || selectedLockedStaffCount > 0}
                    title={
                      selectedLockedStaffCount > 0
                        ? `10-Day Hold active on ${selectedLockedStaffCount} selected user${selectedLockedStaffCount === 1 ? "" : "s"}`
                        : undefined
                    }
                    className="gap-1.5"
                  >
                    {selectedLockedStaffCount > 0 ? <Lock className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                    Permanently Delete Selected ({selectedUserIds.size})
                  </Button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12 text-center">
                      <input
                        type="checkbox"
                        aria-label="Select all deleted users"
                        checked={allUsersSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = !allUsersSelected && someUsersSelected;
                        }}
                        onChange={toggleSelectAllUsers}
                        className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                      />
                    </TableHead>
                    <TableHead>Name</TableHead>
                    <TableHead>Email</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Previously Assigned Clinic</TableHead>
                    <TableHead>Deleted Date</TableHead>
                    <TableHead>Deleted By</TableHead>
                    <TableHead>Deletion Period / Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleStaffMembers.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9} className="h-32 text-center text-muted-foreground">
                        The Trash is empty. No deleted users found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    visibleStaffMembers.map((member) => {
                      const memberKey = getStaffMemberKey(member);
                      const deletedFormatted = member.deletedAt
                        ? new Date(member.deletedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently";
                      const retention = getTrashRetentionStatus(member.deletedAt);

                      return (
                        <TableRow key={memberKey} className={selectedUserIds.has(memberKey) ? "bg-muted/40" : undefined}>
                          <TableCell className="w-12 text-center">
                            <input
                              type="checkbox"
                              aria-label={`Select ${member.name}`}
                              checked={selectedUserIds.has(memberKey)}
                              onChange={() => toggleSelectOneUser(memberKey)}
                              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="grid h-9 w-9 place-items-center rounded-full bg-muted text-muted-foreground text-xs font-bold">
                                {member.name.split(" ").map((n) => n[0]).slice(0, 2).join("")}
                              </div>
                              <div className="min-w-0">
                                <div className="font-semibold line-through text-muted-foreground">{member.name}</div>
                                <div className="font-mono text-xs text-muted-foreground">{formatClinicEntityId("ST", member.employeeNumber || member.id, resolveClinicCode(member.clinicId || member.previousClinicId, [...clinics, ...binClinics]))}</div>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {member.email}
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="font-medium text-muted-foreground">
                              {roleLabels[member.role] || member.role}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            <div className="flex items-center gap-1.5">
                              <Building2 className="h-3.5 w-3.5" />
                              <span>{member.previousClinicName || "None"}</span>
                            </div>
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums text-sm">
                            {deletedFormatted}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {member.deletedBy || "Super Admin"}
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              {!retention.canPermanentlyDelete ? (
                                <Badge variant="outline" className="border-amber-500/40 text-amber-700 bg-amber-500/10 font-medium text-[11px] gap-1">
                                  <Lock className="h-3 w-3" />
                                  10-Day Hold ({retention.daysUntilEligible}d left)
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 bg-emerald-500/10 font-medium text-[11px] gap-1">
                                  Eligible for permanent deletion
                                </Badge>
                              )}
                              <div className="text-[11px] text-muted-foreground tabular-nums">
                                Auto-purges in {retention.daysUntilPurge} days
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setRestoreUserTarget(member)}
                                title={`Restore ${member.name}`}
                              >
                                <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                Restore
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                disabled={!retention.canPermanentlyDelete}
                                onClick={() => setDeleteUserTarget(member)}
                                title={
                                  retention.canPermanentlyDelete
                                    ? `Permanently Delete ${member.name}`
                                    : `10-Day Hold active: ${retention.daysUntilEligible} day(s) left before permanent deletion`
                                }
                              >
                                {!retention.canPermanentlyDelete ? (
                                  <Lock className="mr-1.5 h-3.5 w-3.5" />
                                ) : (
                                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                Delete Permanently
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </TabsContent>

        {/* PATIENTS TAB */}
        <TabsContent value="patients" className="space-y-4">
          <div className="rounded-2xl border bg-card shadow-soft">
            <div className="flex items-center justify-between border-b p-4 text-sm font-medium text-muted-foreground">
              <div className="flex items-center gap-2">
                <UsersRound className="h-4 w-4 text-destructive" />
                <span>{visiblePatients.length} deleted patient{visiblePatients.length === 1 ? "" : "s"} in Trash</span>
              </div>
              {visiblePatients.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30 gap-1.5"
                  disabled={eligiblePatientsCount === 0}
                  title={
                    eligiblePatientsCount === 0
                      ? "10-Day Hold active: all trashed patients are protected for 10 days before permanent deletion."
                      : `Select ${eligiblePatientsCount} eligible patient${eligiblePatientsCount === 1 ? "" : "s"} for permanent deletion`
                  }
                  onClick={() => {
                    setSelectedPatientIds(
                      new Set(
                        visiblePatients
                          .filter((p) => isEligibleForPermanentDelete(p.deletedAt))
                          .map((p) => p.id)
                      )
                    );
                    setShowBulkDeletePatientsDialog(true);
                  }}
                >
                  {eligiblePatientsCount === 0 && <Lock className="h-3.5 w-3.5" />}
                  Delete All Patients from Trash
                </Button>
              )}
            </div>

            {/* Bulk Selection Toolbar for Patients */}
            {selectedPatientIds.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-3 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <CheckSquare className="h-4 w-4 text-destructive" />
                  <span>{selectedPatientIds.size} patient{selectedPatientIds.size === 1 ? "" : "s"} selected in Trash</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedPatientIds(new Set())}
                    disabled={isProcessing}
                  >
                    Clear selection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-emerald-500/40 text-emerald-700 hover:bg-emerald-50"
                    onClick={() => setShowBulkRestorePatientsDialog(true)}
                    disabled={isProcessing}
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                    Restore Selected ({selectedPatientIds.size})
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowBulkDeletePatientsDialog(true)}
                    disabled={isProcessing || selectedLockedPatientsCount > 0}
                    title={
                      selectedLockedPatientsCount > 0
                        ? `10-Day Hold active on ${selectedLockedPatientsCount} selected patient${selectedLockedPatientsCount === 1 ? "" : "s"}`
                        : undefined
                    }
                  >
                    {selectedLockedPatientsCount > 0 ? (
                      <Lock className="mr-1.5 h-3.5 w-3.5" />
                    ) : (
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Permanently Delete Selected ({selectedPatientIds.size})
                  </Button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12 text-center">
                      <input
                        type="checkbox"
                        aria-label="Select all deleted patients"
                        checked={allPatientsSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = !allPatientsSelected && somePatientsSelected;
                        }}
                        onChange={toggleSelectAllPatients}
                        className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                      />
                    </TableHead>
                    <TableHead>Patient</TableHead>
                    <TableHead>ID / MRN</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead>Age / Gender</TableHead>
                    <TableHead>Deleted Date</TableHead>
                    <TableHead>Deleted By</TableHead>
                    <TableHead>Deletion Period / Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visiblePatients.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9} className="h-32 text-center text-muted-foreground">
                        The Trash is empty. No deleted patients found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    visiblePatients.map((patient) => {
                      const deletedFormatted = patient.deletedAt
                        ? new Date(patient.deletedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently";
                      const retention = getTrashRetentionStatus(patient.deletedAt);

                      return (
                        <TableRow key={patient.id}>
                          <TableCell className="w-12 text-center">
                            <input
                              type="checkbox"
                              aria-label={`Select ${patient.name}`}
                              checked={selectedPatientIds.has(patient.id)}
                              onChange={() => toggleSelectOnePatient(patient.id)}
                              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                            />
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center gap-3">
                              <div className="grid h-9 w-9 place-items-center rounded-full bg-muted text-muted-foreground text-xs font-bold">
                                {patient.name.split(" ").map((n) => n[0]).slice(0, 2).join("")}
                              </div>
                              <div className="min-w-0">
                                <div className="font-semibold line-through text-muted-foreground">{patient.name}</div>
                                <div className="text-xs font-mono font-medium text-muted-foreground">{resolveClinicCode(patient.clinicId, [...clinics, ...binClinics])}</div>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-xs text-muted-foreground">
                            {formatPatientId(patient.id, patient.medicalRecordNumber, resolveClinicCode(patient.clinicId, [...clinics, ...binClinics]))}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {patient.phone}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {patient.age}y · {patient.gender}
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums text-sm">
                            {deletedFormatted}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {patient.deletedBy || "Clinical Admin"}
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              {!retention.canPermanentlyDelete ? (
                                <Badge variant="outline" className="border-amber-500/40 text-amber-700 bg-amber-500/10 font-medium text-[11px] gap-1">
                                  <Lock className="h-3 w-3" />
                                  10-Day Hold ({retention.daysUntilEligible}d left)
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 bg-emerald-500/10 font-medium text-[11px] gap-1">
                                  Eligible for permanent deletion
                                </Badge>
                              )}
                              <div className="text-[11px] text-muted-foreground tabular-nums">
                                Auto-purges in {retention.daysUntilPurge} days
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setRestorePatientTarget(patient)}
                                title={`Restore ${patient.name}`}
                              >
                                <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                Restore
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                disabled={!retention.canPermanentlyDelete}
                                onClick={() => setDeletePatientTarget(patient)}
                                title={
                                  retention.canPermanentlyDelete
                                    ? `Permanently Delete ${patient.name}`
                                    : `10-Day Hold active: ${retention.daysUntilEligible} day(s) left before permanent deletion`
                                }
                              >
                                {!retention.canPermanentlyDelete ? (
                                  <Lock className="mr-1.5 h-3.5 w-3.5" />
                                ) : (
                                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                Delete Permanently
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </TabsContent>

        {/* BILLS TAB */}
        <TabsContent value="bills" className="space-y-4">
          <div className="rounded-2xl border bg-card shadow-soft">
            <div className="flex items-center justify-between border-b p-4 text-sm font-medium text-muted-foreground">
              <div className="flex items-center gap-2">
                <Receipt className="h-4 w-4 text-destructive" />
                <span>{visibleBills.length} deleted bill{visibleBills.length === 1 ? "" : "s"} in Trash</span>
              </div>
              {visibleBills.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30 gap-1.5"
                  disabled={eligibleBillsCount === 0}
                  title={
                    eligibleBillsCount === 0
                      ? "10-Day Hold active: all trashed bills are protected for 10 days before permanent deletion."
                      : `Select ${eligibleBillsCount} eligible bill${eligibleBillsCount === 1 ? "" : "s"} for permanent deletion`
                  }
                  onClick={() => {
                    setSelectedBillIds(
                      new Set(
                        visibleBills
                          .filter((b) => isEligibleForPermanentDelete(b.deletedAt))
                          .map((b) => b.id)
                      )
                    );
                    setShowBulkDeleteBillsDialog(true);
                  }}
                >
                  {eligibleBillsCount === 0 && <Lock className="h-3.5 w-3.5" />}
                  Delete All Bills from Trash
                </Button>
              )}
            </div>

            {/* Bulk Selection Toolbar for Bills */}
            {selectedBillIds.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-3 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <CheckSquare className="h-4 w-4 text-destructive" />
                  <span>{selectedBillIds.size} bill{selectedBillIds.size === 1 ? "" : "s"} selected in Trash</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedBillIds(new Set())}
                    disabled={isProcessing}
                  >
                    Clear selection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-emerald-500/40 text-emerald-700 hover:bg-emerald-50"
                    onClick={() => setShowBulkRestoreBillsDialog(true)}
                    disabled={isProcessing}
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                    Restore Selected ({selectedBillIds.size})
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowBulkDeleteBillsDialog(true)}
                    disabled={isProcessing || selectedLockedBillsCount > 0}
                    title={
                      selectedLockedBillsCount > 0
                        ? `10-Day Hold active on ${selectedLockedBillsCount} selected bill${selectedLockedBillsCount === 1 ? "" : "s"}`
                        : undefined
                    }
                  >
                    {selectedLockedBillsCount > 0 ? (
                      <Lock className="mr-1.5 h-3.5 w-3.5" />
                    ) : (
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Permanently Delete Selected ({selectedBillIds.size})
                  </Button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-12 text-center">
                      <input
                        type="checkbox"
                        aria-label="Select all deleted bills"
                        checked={allBillsSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = !allBillsSelected && someBillsSelected;
                        }}
                        onChange={toggleSelectAllBills}
                        className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                      />
                    </TableHead>
                    <TableHead>Invoice</TableHead>
                    <TableHead>Patient</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead className="text-right">Amount</TableHead>
                    <TableHead>Deleted Date</TableHead>
                    <TableHead>Deleted By</TableHead>
                    <TableHead>Deletion Period / Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleBills.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={9} className="h-32 text-center text-muted-foreground">
                        The Trash is empty. No deleted bills found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    visibleBills.map((bill) => {
                      const deletedFormatted = bill.deletedAt
                        ? new Date(bill.deletedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently";
                      const retention = getTrashRetentionStatus(bill.deletedAt);
                      const bClinicCode = resolveClinicCode(bill.clinicId, [...clinics, ...binClinics]);
                      const invoiceCode = formatInvoiceId(bill.id, bClinicCode);

                      return (
                        <TableRow key={bill.id}>
                          <TableCell className="w-12 text-center">
                            <input
                              type="checkbox"
                              aria-label={`Select invoice ${invoiceCode}`}
                              checked={selectedBillIds.has(bill.id)}
                              onChange={() => toggleSelectOneBill(bill.id)}
                              className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                            />
                          </TableCell>
                          <TableCell className="font-mono text-xs font-semibold text-primary line-through">
                            {invoiceCode}
                          </TableCell>
                          <TableCell className="text-sm font-medium">
                            {bill.patient}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {bill.date}
                          </TableCell>
                          <TableCell className="text-right tabular-nums text-sm font-medium">
                            ₹{bill.amount.toFixed(2)}
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums text-sm">
                            {deletedFormatted}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {bill.deletedBy || "Clinical Admin"}
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              {!retention.canPermanentlyDelete ? (
                                <Badge variant="outline" className="border-amber-500/40 text-amber-700 bg-amber-500/10 font-medium text-[11px] gap-1">
                                  <Lock className="h-3 w-3" />
                                  10-Day Hold ({retention.daysUntilEligible}d left)
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 bg-emerald-500/10 font-medium text-[11px] gap-1">
                                  Eligible for permanent deletion
                                </Badge>
                              )}
                              <div className="text-[11px] text-muted-foreground tabular-nums">
                                Auto-purges in {retention.daysUntilPurge} days
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <Button
                                size="sm"
                                variant="outline"
                                onClick={() => setRestoreBillTarget(bill)}
                                title={`Restore invoice ${invoiceCode}`}
                              >
                                <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                Restore
                              </Button>
                              <Button
                                size="sm"
                                variant="destructive"
                                disabled={!retention.canPermanentlyDelete}
                                onClick={() => setDeleteBillTarget(bill)}
                                title={
                                  retention.canPermanentlyDelete
                                    ? `Permanently Delete invoice ${invoiceCode}`
                                    : `10-Day Hold active: ${retention.daysUntilEligible} day(s) left before permanent deletion`
                                }
                              >
                                {!retention.canPermanentlyDelete ? (
                                  <Lock className="mr-1.5 h-3.5 w-3.5" />
                                ) : (
                                  <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                )}
                                Delete Permanently
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </TabsContent>

        {/* PRESCRIPTIONS TAB */}
        <TabsContent value="prescriptions" className="space-y-4">
          <div className="rounded-2xl border bg-card shadow-soft">
            <div className="flex items-center justify-between border-b p-4 text-sm font-medium text-muted-foreground">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-destructive" />
                <span>{visiblePrescriptions.length} deleted prescription{visiblePrescriptions.length === 1 ? "" : "s"} in Trash</span>
              </div>
              {isClinicAdmin && visiblePrescriptions.length > 0 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="text-destructive hover:bg-destructive/10 hover:text-destructive border-destructive/30 gap-1.5"
                  disabled={eligiblePrescriptionsCount === 0}
                  title={
                    eligiblePrescriptionsCount === 0
                      ? "10-Day Hold active: all trashed prescriptions are protected for 10 days before permanent deletion."
                      : `Select ${eligiblePrescriptionsCount} eligible prescription${eligiblePrescriptionsCount === 1 ? "" : "s"} for permanent deletion`
                  }
                  onClick={() => {
                    setSelectedPrescriptionIds(
                      new Set(
                        visiblePrescriptions
                          .filter((rx) => isEligibleForPermanentDelete(rx.deletedAt))
                          .map((rx) => rx.id)
                      )
                    );
                    setShowBulkDeletePrescriptionsDialog(true);
                  }}
                >
                  {eligiblePrescriptionsCount === 0 && <Lock className="h-3.5 w-3.5" />}
                  Delete All Prescriptions from Trash
                </Button>
              )}
            </div>

            {/* Bulk Selection Toolbar for Prescriptions */}
            {isClinicAdmin && selectedPrescriptionIds.size > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-destructive/5 px-4 py-3 text-sm">
                <div className="flex items-center gap-2 font-medium text-foreground">
                  <CheckSquare className="h-4 w-4 text-destructive" />
                  <span>{selectedPrescriptionIds.size} prescription{selectedPrescriptionIds.size === 1 ? "" : "s"} selected in Trash</span>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setSelectedPrescriptionIds(new Set())}
                    disabled={isProcessing}
                  >
                    Clear selection
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="border-emerald-500/40 text-emerald-700 hover:bg-emerald-50"
                    onClick={() => setShowBulkRestorePrescriptionsDialog(true)}
                    disabled={isProcessing}
                  >
                    <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                    Restore Selected ({selectedPrescriptionIds.size})
                  </Button>
                  <Button
                    size="sm"
                    variant="destructive"
                    onClick={() => setShowBulkDeletePrescriptionsDialog(true)}
                    disabled={isProcessing || selectedLockedPrescriptionsCount > 0}
                    title={
                      selectedLockedPrescriptionsCount > 0
                        ? `10-Day Hold active on ${selectedLockedPrescriptionsCount} selected prescription${selectedLockedPrescriptionsCount === 1 ? "" : "s"}`
                        : undefined
                    }
                  >
                    {selectedLockedPrescriptionsCount > 0 ? (
                      <Lock className="mr-1.5 h-3.5 w-3.5" />
                    ) : (
                      <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    )}
                    Permanently Delete Selected ({selectedPrescriptionIds.size})
                  </Button>
                </div>
              </div>
            )}

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    {isClinicAdmin && (
                      <TableHead className="w-12 text-center">
                        <input
                          type="checkbox"
                          aria-label="Select all deleted prescriptions"
                          checked={isAllPrescriptionsSelected}
                          onChange={toggleSelectAllPrescriptions}
                          disabled={visiblePrescriptions.length === 0}
                          className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                        />
                      </TableHead>
                    )}
                    <TableHead>Prescription</TableHead>
                    <TableHead>Patient</TableHead>
                    <TableHead>Doctor</TableHead>
                    <TableHead>Diagnosis / Illness</TableHead>
                    <TableHead>Deleted Date</TableHead>
                    <TableHead>Deleted By</TableHead>
                    <TableHead>Deletion Period / Status</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visiblePrescriptions.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={isClinicAdmin ? 9 : 8} className="h-32 text-center text-muted-foreground">
                        The Trash is empty. No deleted prescriptions found.
                      </TableCell>
                    </TableRow>
                  ) : (
                    visiblePrescriptions.map((rx) => {
                      const deletedFormatted = rx.deletedAt
                        ? new Date(rx.deletedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "Recently";
                      const retention = getTrashRetentionStatus(rx.deletedAt);
                      const rxClinicCode = resolveClinicCode(rx.clinicId, [...clinics, ...binClinics]);
                      const rxCode = formatPrescriptionId(rx.id, rxClinicCode);
                      const details = resolvePrescriptionDetails(rx);

                      return (
                        <TableRow key={rx.id}>
                          {isClinicAdmin && (
                            <TableCell className="w-12 text-center">
                              <input
                                type="checkbox"
                                aria-label={`Select prescription ${rxCode}`}
                                checked={selectedPrescriptionIds.has(rx.id)}
                                onChange={() => toggleSelectPrescription(rx.id)}
                                className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary cursor-pointer accent-primary"
                              />
                            </TableCell>
                          )}
                          <TableCell className="font-mono text-xs font-semibold text-primary line-through">
                            {rxCode}
                          </TableCell>
                          <TableCell className="text-sm font-medium">
                            {rx.patient}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {rx.doctor}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm max-w-[200px] truncate">
                            {details.primaryIllness || rx.diagnosis || "—"}
                          </TableCell>
                          <TableCell className="text-muted-foreground tabular-nums text-sm">
                            {deletedFormatted}
                          </TableCell>
                          <TableCell className="text-muted-foreground text-sm">
                            {rx.deletedBy || "Clinical Admin"}
                          </TableCell>
                          <TableCell>
                            <div className="space-y-1">
                              {!retention.canPermanentlyDelete ? (
                                <Badge variant="outline" className="border-amber-500/40 text-amber-700 bg-amber-500/10 font-medium text-[11px] gap-1">
                                  <Lock className="h-3 w-3" />
                                  10-Day Hold ({retention.daysUntilEligible}d left)
                                </Badge>
                              ) : (
                                <Badge variant="outline" className="border-emerald-500/40 text-emerald-700 bg-emerald-500/10 font-medium text-[11px] gap-1">
                                  Eligible for permanent deletion
                                </Badge>
                              )}
                              <div className="text-[11px] text-muted-foreground tabular-nums">
                                Auto-purges in {retention.daysUntilPurge} days
                              </div>
                            </div>
                          </TableCell>
                          <TableCell className="text-right">
                            {isClinicAdmin ? (
                              <div className="flex items-center justify-end gap-1.5">
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() => setRestorePrescriptionTarget(rx)}
                                  title={`Restore prescription ${rxCode}`}
                                >
                                  <RotateCcw className="mr-1.5 h-3.5 w-3.5 text-emerald-600" />
                                  Restore
                                </Button>
                                <Button
                                  size="sm"
                                  variant="destructive"
                                  disabled={!retention.canPermanentlyDelete}
                                  onClick={() => setDeletePrescriptionTarget(rx)}
                                  title={
                                    retention.canPermanentlyDelete
                                      ? `Permanently Delete prescription ${rxCode}`
                                      : `10-Day Hold active: ${retention.daysUntilEligible} day(s) left before permanent deletion`
                                  }
                                >
                                  {!retention.canPermanentlyDelete ? (
                                    <Lock className="mr-1.5 h-3.5 w-3.5" />
                                  ) : (
                                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                                  )}
                                  Delete Permanently
                                </Button>
                              </div>
                            ) : (
                              <span className="text-xs text-muted-foreground">Clinical Admin only</span>
                            )}
                          </TableCell>
                        </TableRow>
                      );
                    })
                  )}
                </TableBody>
              </Table>
            </div>
          </div>
        </TabsContent>
      </Tabs>

      {/* Restore Clinic Confirmation Dialog */}
      <Dialog open={Boolean(restoreTarget)} onOpenChange={(open) => { if (!open) setRestoreTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Clinic
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to restore <strong>{restoreTarget?.name}</strong>?
              The clinic will be reactivated and moved back to the active clinics list.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestoreTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleRestore} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : "Confirm Restore"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Restore Confirmation Dialog */}
      <Dialog open={showBulkRestoreDialog} onOpenChange={(open) => { if (!open) setShowBulkRestoreDialog(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-emerald-700">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore {selectedIds.size} Clinic{selectedIds.size === 1 ? "" : "s"}
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to restore the <strong>{selectedIds.size}</strong> selected clinic{selectedIds.size === 1 ? "" : "s"}?
              They will be reactivated and moved back to the active clinics directory.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRestoreDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleBulkRestore} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : `Restore ${selectedIds.size} Clinics`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Permanent Delete Clinic Confirmation Dialog */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action <strong>cannot be undone</strong>. Permanently delete this record? Are you sure you want to permanently delete <strong>{deleteTarget?.name}</strong>?
              </p>
              <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1.5">
                <div className="flex items-center gap-1.5 font-semibold text-sm text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Warning: All Associated Users Will Be Permanently Removed</span>
                </div>
                <p>
                  Permanently deleting this clinic will immediately and permanently erase all users associated with this clinic:
                </p>
                <ul className="list-disc list-inside font-medium space-y-0.5 pl-1">
                  <li>Clinical Admin</li>
                  <li>Doctors</li>
                  <li>Receptionists</li>
                  <li>Any other users assigned to this clinic</li>
                </ul>
                <p className="font-semibold pt-1">
                  Users cannot remain assigned to a clinic that no longer exists.
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                All patient medical records, appointments, prescriptions, and bills will also be completely erased from the database.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handlePermanentDelete} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : "Permanently Delete Clinic & Users"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Permanent Delete Confirmation Dialog */}
      <Dialog open={showBulkDeleteDialog} onOpenChange={(open) => { if (!open) setShowBulkDeleteDialog(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanently Delete {selectedIds.size} Clinic{selectedIds.size === 1 ? "" : "s"}
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action <strong>cannot be undone</strong>. Permanently delete this record? Are you sure you want to permanently delete the <strong>{selectedIds.size}</strong> selected clinic{selectedIds.size === 1 ? "" : "s"}?
              </p>
              <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1.5">
                <div className="flex items-center gap-1.5 font-semibold text-sm text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Warning: All Associated Users Will Be Permanently Removed</span>
                </div>
                <p>
                  Permanently deleting these clinics will immediately erase all associated users across all selected clinics:
                </p>
                <ul className="list-disc list-inside font-medium space-y-0.5 pl-1">
                  <li>Clinical Admins</li>
                  <li>Doctors</li>
                  <li>Receptionists</li>
                  <li>Any other users assigned to these clinics</li>
                </ul>
                <p className="font-semibold pt-1">
                  Users cannot remain assigned to clinics that no longer exist.
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                All associated records, staff, and clinical data will be permanently purged immediately.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkDeleteDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleBulkPermanentDelete} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : `Delete ${selectedIds.size} Clinics & Users`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Empty All Trash Confirmation Dialog */}
      <Dialog open={showEmptyTrashDialog} onOpenChange={(open) => { if (!open) setShowEmptyTrashDialog(false); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Empty Entire Clinic Trash
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action <strong>cannot be undone</strong>. Permanently delete <strong>{eligibleClinicsCount} eligible clinic{eligibleClinicsCount === 1 ? "" : "s"}</strong> currently ready for purge? Any clinics still inside the 10-Day Safety Lock remain protected in Trash.
              </p>
              <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1.5">
                <div className="flex items-center gap-1.5 font-semibold text-sm text-destructive">
                  <AlertTriangle className="h-4 w-4 shrink-0" />
                  <span>Warning: All Associated Users Will Be Permanently Removed</span>
                </div>
                <p>
                  All associated users across all trashed clinics will be erased permanently:
                </p>
                <ul className="list-disc list-inside font-medium space-y-0.5 pl-1">
                  <li>Clinical Admins</li>
                  <li>Doctors</li>
                  <li>Receptionists</li>
                  <li>Any other users assigned to these clinics</li>
                </ul>
                <p className="font-semibold pt-1">
                  No users can remain assigned to clinics that no longer exist.
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                All hospital data, staff memberships, patients, appointments, and bills will be erased permanently.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowEmptyTrashDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleEmptyTrash} disabled={isProcessing || eligibleClinicsCount === 0}>
              {isProcessing ? "Emptying Trash..." : "Empty Trash & Erase All Users"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Restore User Confirmation Dialog */}
      <Dialog open={Boolean(restoreUserTarget)} onOpenChange={(open) => { if (!open) setRestoreUserTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore User
            </DialogTitle>
            <DialogDescription>
              Are you sure you want to restore <strong>{restoreUserTarget?.name}</strong>?
              The user will be reactivated and returned to User Management.
            </DialogDescription>
          </DialogHeader>
          {restoreUserTarget?.previousClinicName && (
            <div className="rounded-xl border bg-muted/40 p-3 text-xs space-y-1">
              <div className="text-muted-foreground">Previously Assigned Clinic:</div>
              <div className="font-semibold text-foreground flex items-center gap-1.5">
                <Building2 className="h-3.5 w-3.5 text-primary" />
                {restoreUserTarget.previousClinicName}
              </div>
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestoreUserTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleRestoreUser} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : "Confirm Restore"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Permanent Delete User Confirmation Dialog */}
      <Dialog open={Boolean(deleteUserTarget)} onOpenChange={(open) => { if (!open) setDeleteUserTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action cannot be undone. Permanently delete this record?
              </p>
              {deleteUserTarget && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
                  <div className="font-semibold text-sm">{deleteUserTarget.name}</div>
                  <div>{deleteUserTarget.email}</div>
                  <div>Role: {roleLabels[deleteUserTarget.role] || deleteUserTarget.role}</div>
                  {deleteUserTarget.previousClinicName && (
                    <div>Previously assigned to: {deleteUserTarget.previousClinicName}</div>
                  )}
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteUserTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handlePermanentDeleteUser} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : "Delete Permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Bulk Restore Users Dialog */}
      <Dialog open={showBulkRestoreUsersDialog} onOpenChange={setShowBulkRestoreUsersDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Selected Users
            </DialogTitle>
            <DialogDescription className="pt-2 text-left">
              Are you sure you want to restore {selectedUserIds.size} user{selectedUserIds.size === 1 ? "" : "s"}?
              Their accounts will be reactivated with their previous hospital assignments.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRestoreUsersDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleBulkRestoreUsers} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : `Restore ${selectedUserIds.size} Users`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Permanent Delete Users Dialog */}
      <Dialog open={showBulkDeleteUsersDialog} onOpenChange={setShowBulkDeleteUsersDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="pt-2 text-left space-y-2">
              <p>
                This action cannot be undone. Permanently delete {selectedUserIds.size} selected user record{selectedUserIds.size === 1 ? "" : "s"}?
              </p>
              <p className="text-xs text-muted-foreground">
                All associated credentials and profile records will be permanently removed.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkDeleteUsersDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleBulkPermanentDeleteUsers} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : `Permanently Delete ${selectedUserIds.size} Users`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Restore Patient Confirmation Dialog */}
      <Dialog open={Boolean(restorePatientTarget)} onOpenChange={(open) => { if (!open) setRestorePatientTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-foreground">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Patient
            </DialogTitle>
            <DialogDescription className="pt-2 text-left">
              Are you sure you want to restore this patient record?
            </DialogDescription>
          </DialogHeader>
          {restorePatientTarget && (
            <div className="rounded-xl border bg-muted/40 p-3 text-xs space-y-1">
              <div className="font-semibold text-sm text-foreground">{restorePatientTarget.name}</div>
              <div className="text-muted-foreground font-mono">ID: {formatPatientId(restorePatientTarget.id, restorePatientTarget.medicalRecordNumber, resolveClinicCode(restorePatientTarget.clinicId, [...clinics, ...binClinics]))}</div>
              {restorePatientTarget.phone && <div className="text-muted-foreground">Phone: {restorePatientTarget.phone}</div>}
              {restorePatientTarget.email && <div className="text-muted-foreground">Email: {restorePatientTarget.email}</div>}
            </div>
          )}
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestorePatientTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleRestorePatient} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : "Confirm Restore"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Permanent Delete Patient Confirmation Dialog */}
      <Dialog open={Boolean(deletePatientTarget)} onOpenChange={(open) => { if (!open) setDeletePatientTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action cannot be undone. Permanently delete this patient record?
              </p>
              {deletePatientTarget && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
                  <div className="font-semibold text-sm">{deletePatientTarget.name}</div>
                  <div className="font-mono">ID: {formatPatientId(deletePatientTarget.id, deletePatientTarget.medicalRecordNumber, resolveClinicCode(deletePatientTarget.clinicId, [...clinics, ...binClinics]))}</div>
                  {deletePatientTarget.email && <div>{deletePatientTarget.email}</div>}
                  {deletePatientTarget.phone && <div>{deletePatientTarget.phone}</div>}
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeletePatientTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handlePermanentDeletePatient} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : "Delete Permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Restore Patients Dialog */}
      <Dialog open={showBulkRestorePatientsDialog} onOpenChange={setShowBulkRestorePatientsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Selected Patients
            </DialogTitle>
            <DialogDescription className="pt-2 text-left">
              Are you sure you want to restore {selectedPatientIds.size} patient record{selectedPatientIds.size === 1 ? "" : "s"}?
              They will be made active again in patient management.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRestorePatientsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleBulkRestorePatients} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : `Restore ${selectedPatientIds.size} Patients`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Permanent Delete Patients Dialog */}
      <Dialog open={showBulkDeletePatientsDialog} onOpenChange={setShowBulkDeletePatientsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="pt-2 text-left space-y-2">
              <p>
                This action cannot be undone. Permanently delete {selectedPatientIds.size} selected patient record{selectedPatientIds.size === 1 ? "" : "s"}?
              </p>
              <p className="text-xs text-muted-foreground">
                All associated medical notes and patient records will be permanently removed.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkDeletePatientsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleBulkPermanentDeletePatients} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : `Permanently Delete ${selectedPatientIds.size} Patients`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {/* Restore Bill Confirmation Dialog */}
      <Dialog open={Boolean(restoreBillTarget)} onOpenChange={(open) => { if (!open) setRestoreBillTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Invoice
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                Restore this invoice back to active billing records?
              </p>
              {restoreBillTarget && (
                <div className="rounded-xl border bg-muted/40 p-3 text-xs space-y-1">
                  <div className="font-semibold text-sm">
                    {formatInvoiceId(restoreBillTarget.id, resolveClinicCode(restoreBillTarget.clinicId, [...clinics, ...binClinics]))}
                  </div>
                  <div>Patient: {restoreBillTarget.patient}</div>
                  <div>Amount: ₹{restoreBillTarget.amount.toFixed(2)}</div>
                  <div>Date: {restoreBillTarget.date}</div>
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestoreBillTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleRestoreBill} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : "Restore Invoice"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Permanent Delete Bill Confirmation Dialog */}
      <Dialog open={Boolean(deleteBillTarget)} onOpenChange={(open) => { if (!open) setDeleteBillTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action cannot be undone. Permanently delete this invoice?
              </p>
              {deleteBillTarget && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
                  <div className="font-semibold text-sm">
                    {formatInvoiceId(deleteBillTarget.id, resolveClinicCode(deleteBillTarget.clinicId, [...clinics, ...binClinics]))}
                  </div>
                  <div>Patient: {deleteBillTarget.patient}</div>
                  <div>Amount: ₹{deleteBillTarget.amount.toFixed(2)}</div>
                  <div>Date: {deleteBillTarget.date}</div>
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeleteBillTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handlePermanentDeleteBill} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : "Delete Permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Restore Bills Dialog */}
      <Dialog open={showBulkRestoreBillsDialog} onOpenChange={setShowBulkRestoreBillsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Selected Invoices
            </DialogTitle>
            <DialogDescription className="pt-2 text-left">
              Are you sure you want to restore {selectedBillIds.size} invoice{selectedBillIds.size === 1 ? "" : "s"}?
              They will be made active again in billing records.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRestoreBillsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleBulkRestoreBills} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : `Restore ${selectedBillIds.size} Invoices`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Permanent Delete Bills Dialog */}
      <Dialog open={showBulkDeleteBillsDialog} onOpenChange={setShowBulkDeleteBillsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="pt-2 text-left space-y-2">
              <p>
                This action cannot be undone. Permanently delete {selectedBillIds.size} selected invoice{selectedBillIds.size === 1 ? "" : "s"}?
              </p>
              <p className="text-xs text-muted-foreground">
                All associated invoice items and payment records will be permanently removed.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkDeleteBillsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleBulkPermanentDeleteBills} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : `Permanently Delete ${selectedBillIds.size} Invoices`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Restore Prescription Confirmation Dialog */}
      <Dialog open={Boolean(restorePrescriptionTarget)} onOpenChange={(open) => { if (!open) setRestorePrescriptionTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Prescription
            </DialogTitle>
            <DialogDescription className="space-y-2 pt-1 text-left">
              <p>
                Are you sure you want to restore prescription{" "}
                <strong>
                  {restorePrescriptionTarget
                    ? formatPrescriptionId(
                        restorePrescriptionTarget.id,
                        resolveClinicCode(restorePrescriptionTarget.clinicId, [...clinics, ...binClinics])
                      )
                    : ""}
                </strong>
                ?
              </p>
              {restorePrescriptionTarget && (
                <div className="rounded-xl border bg-muted/40 p-3 text-xs space-y-1">
                  <div>Patient: {restorePrescriptionTarget.patient}</div>
                  <div>Doctor: {restorePrescriptionTarget.doctor}</div>
                  <div>Date: {restorePrescriptionTarget.date}</div>
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRestorePrescriptionTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleRestorePrescription} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : "Confirm Restore"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Single Permanent Delete Prescription Confirmation Dialog */}
      <Dialog open={Boolean(deletePrescriptionTarget)} onOpenChange={(open) => { if (!open) setDeletePrescriptionTarget(null); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <p>
                This action cannot be undone. Permanently delete this prescription?
              </p>
              {deletePrescriptionTarget && (
                <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive space-y-1">
                  <div className="font-semibold text-sm">
                    {formatPrescriptionId(
                      deletePrescriptionTarget.id,
                      resolveClinicCode(deletePrescriptionTarget.clinicId, [...clinics, ...binClinics])
                    )}
                  </div>
                  <div>Patient: {deletePrescriptionTarget.patient}</div>
                  <div>Doctor: {deletePrescriptionTarget.doctor}</div>
                  <div>Date: {deletePrescriptionTarget.date}</div>
                </div>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setDeletePrescriptionTarget(null)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handlePermanentDeletePrescription} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : "Delete Permanently"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Restore Prescriptions Dialog */}
      <Dialog open={showBulkRestorePrescriptionsDialog} onOpenChange={setShowBulkRestorePrescriptionsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <RotateCcw className="h-5 w-5 text-emerald-600" /> Restore Selected Prescriptions
            </DialogTitle>
            <DialogDescription className="pt-2 text-left">
              Are you sure you want to restore {selectedPrescriptionIds.size} prescription{selectedPrescriptionIds.size === 1 ? "" : "s"}?
              They will be returned to active patient records and prescription listings.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkRestorePrescriptionsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button onClick={handleBulkRestorePrescriptions} disabled={isProcessing} className="bg-emerald-600 hover:bg-emerald-700">
              {isProcessing ? "Restoring..." : `Restore ${selectedPrescriptionIds.size} Prescriptions`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Bulk Permanent Delete Prescriptions Dialog */}
      <Dialog open={showBulkDeletePrescriptionsDialog} onOpenChange={setShowBulkDeletePrescriptionsDialog}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-destructive">
              <AlertTriangle className="h-5 w-5 text-destructive" /> Permanent Deletion Warning
            </DialogTitle>
            <DialogDescription className="pt-2 text-left space-y-2">
              <p>
                This action cannot be undone. Permanently delete {selectedPrescriptionIds.size} selected prescription{selectedPrescriptionIds.size === 1 ? "" : "s"}?
              </p>
              <p className="text-xs text-muted-foreground">
                All associated medication items and prescription records will be permanently removed.
              </p>
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setShowBulkDeletePrescriptionsDialog(false)} disabled={isProcessing}>
              Cancel
            </Button>
            <Button variant="destructive" onClick={handleBulkPermanentDeletePrescriptions} disabled={isProcessing}>
              {isProcessing ? "Deleting..." : `Permanently Delete ${selectedPrescriptionIds.size} Prescriptions`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
