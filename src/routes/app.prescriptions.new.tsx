import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { EntityPicker, toPatientOptions, toDoctorOptions, type PatientOption, type DoctorOption } from "@/components/forms/entity-picker";
import { useAuth } from "@/lib/auth";
import { type LabReport } from "@/lib/workspace-data";
import { useWorkspaceData } from "@/lib/workspace-data";
import { Activity, Plus, Trash2, Send, Printer, FlaskConical, Paperclip, Upload, X, Copy } from "lucide-react";
import { sendWhatsApp } from "@/lib/whatsapp";
import { printDocument } from "@/lib/exporters";
import { formatPatientId, formatPrescriptionId, resolveClinicCode, formatPrescriptionCopyText } from "@/lib/prescription-fields";
import { supabaseConfig } from "@/lib/supabase/config";
import { toast } from "sonner";

type PrescriptionSearch = {
  edit?: string;
  mode?: "lab";
  patient?: string;
};

export const Route = createFileRoute("/app/prescriptions/new")({
  component: NewPrescription,
  validateSearch: (s: Record<string, unknown>): PrescriptionSearch => {
    const search: PrescriptionSearch = {};
    if (typeof s.edit === "string") search.edit = s.edit;
    if (s.mode === "lab") search.mode = "lab";
    if (typeof s.patient === "string") search.patient = s.patient;
    return search;
  },
});

type Med = { name: string; dosage: string; frequency: string; duration: string };

function NewPrescription() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const {
    clinics, patients, doctors, prescriptions, labReports, searchPatients, getPatient,
    savePrescription, saveLabReports,
  } = useWorkspaceData();
  const patientOptions = toPatientOptions(patients);
  const searchPatientOptions = useCallback(
    async (query: string) =>
      toPatientOptions((await searchPatients({ query, limit: 12 })).rows),
    [searchPatients],
  );
  const doctorOptions = toDoctorOptions(doctors.filter(doctor => doctor.status === "Active"));
  const { edit, mode, patient: patientParam } = Route.useSearch();
  const isLabMode = mode === "lab";
  const patientLocked = Boolean(patientParam);

  const seed = useMemo(() => edit ? prescriptions.find(p => p.id === edit) : undefined, [edit, prescriptions]);
  const isDoctor = user?.role === "doctor";
  const isOwnRx = !seed || (isDoctor && (seed.doctorId ? seed.doctorId === user?.userId : seed.doctor === user?.name));

  const [patient, setPatient] = useState<PatientOption | null>(
    patientParam
      ? patientOptions.find(p => p.id === patientParam) ?? null
      : seed ? patientOptions.find(p => p.id === seed.patientId) ?? null : null
  );
  const [doctor, setDoctor] = useState<DoctorOption | null>(
    seed
      ? doctorOptions.find(d => d.raw.name === seed.doctor) ?? null
      : isLabMode
        ? null
        : doctorOptions.length > 0 ? doctorOptions[0] : null
  );
  const [presentingComplaints, setPresentingComplaints] = useState(seed?.presentingComplaints ?? "");
  const [pastIllnessHistory, setPastIllnessHistory] = useState(seed?.pastIllnessHistory ?? "");
  const [clinicalFindings, setClinicalFindings] = useState(seed?.clinicalFindings ?? "");
  const [diagnosis, setDiagnosis] = useState(seed?.diagnosis ?? "");
  const [notes, setNotes] = useState(seed?.notes ?? "");
  const [treatmentNotes, setTreatmentNotes] = useState(seed?.treatmentNotes ?? seed?.notes ?? "");
  const [followup, setFollowup] = useState(seed?.followUp ?? "");

  const adjustTextareaHeight = (element: HTMLTextAreaElement) => {
    element.style.height = "auto";
    const newHeight = Math.min(Math.max(element.scrollHeight, 46), 260);
    element.style.height = `${newHeight}px`;
    element.style.overflowY = element.scrollHeight > 260 ? "auto" : "hidden";
  };

  const handleKeySubmitOrLine = (
    e: React.KeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      const form = e.currentTarget.closest("form");
      if (form) {
        form.requestSubmit();
      }
    }
  };
  const [meds, setMeds] = useState<Med[]>(
    seed?.medicines.map(m => ({ name: m.name, dosage: m.dosage, frequency: m.frequency, duration: m.duration })) ??
    (isLabMode ? [] : [{ name: "", dosage: "", frequency: "", duration: "" }])
  );
  const [labs, setLabs] = useState<LabReport[]>(
    edit ? labReports.filter(l => l.prescriptionId === edit) : []
  );
  const [isSaving, setIsSaving] = useState(false);
  const [newLab, setNewLab] = useState({ test: "", result: "", reference: "", notes: "" });
  const [attachedFile, setAttachedFile] = useState<{ name: string; size: string; dataUrl?: string } | null>(null);

  useEffect(() => {
    if (isLabMode && !seed) {
      setDoctor(null);
    }
  }, [isLabMode, seed]);

  useEffect(() => {
    if (!patientParam || patient?.id === patientParam) return;
    void getPatient(patientParam).then((result) => {
      if (result) setPatient(toPatientOptions([result])[0]);
    });
  }, [getPatient, patient?.id, patientParam]);

  const handleLabFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const formatBytes = (bytes: number) => {
      if (bytes < 1024) return bytes + " B";
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + " KB";
      return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    };
    const reader = new FileReader();
    reader.onload = () => {
      setAttachedFile({
        name: file.name,
        size: formatBytes(file.size),
        dataUrl: typeof reader.result === "string" ? reader.result : undefined,
      });
      toast.success(`Attached ${file.name}`);
    };
    reader.readAsDataURL(file);
  };

  const update = (i: number, k: keyof Med, v: string) =>
    setMeds(meds.map((m, idx) => (idx === i ? { ...m, [k]: v } : m)));

  const enteredMeds = meds.filter(
    (m) => m.name.trim() || m.dosage.trim() || m.frequency.trim() || m.duration.trim(),
  );

  const addLab = () => {
    if (!newLab.test.trim()) { toast.error("Test name required"); return; }
    const id = `LR-${2300 + labs.length + 1}`;
    setLabs([...labs, {
      id, prescriptionId: edit ?? "RX-DRAFT",
      clinicId: user?.clinicId ?? "",
      patient: patient?.primary ?? "", patientId: patient?.id ?? "",
      test: newLab.test, date: new Date().toISOString().slice(0, 10),
      result: newLab.result, reference: newLab.reference, notes: newLab.notes,
      fileName: attachedFile?.name,
      fileData: attachedFile?.dataUrl,
      uploadedBy: user?.name ?? "User",
    }]);
    setNewLab({ test: "", result: "", reference: "", notes: "" });
    setAttachedFile(null);
    toast.success("Lab report added");
  };

  const onSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isOwnRx) { toast.error("You can only edit prescriptions you issued"); return; }
    if (!patient) { toast.error("Please select a patient"); return; }
    if (isLabMode) {
      if (labs.length === 0) { toast.error("Add at least one lab report"); return; }
      setIsSaving(true);
      try {
        await saveLabReports(labs);
        toast.success("Lab report saved");
        navigate({ to: "/app/patients/$id", params: { id: patient.id } });
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Unable to save the lab report");
      } finally {
        setIsSaving(false);
      }
      return;
    }
    if (!doctor) { toast.error("Please select a doctor"); return; }
    if (!diagnosis.trim()) { toast.error("Diagnosis is required"); return; }
    if (
      enteredMeds.some(
        (m) => !m.name.trim() || !m.dosage.trim() || !m.frequency.trim() || !m.duration.trim(),
      )
    ) {
      toast.error("Complete name, dosage, frequency, and duration for each added medicine");
      return;
    }
    setIsSaving(true);
    try {
      const combinedNotes = [
        presentingComplaints.trim() ? `Presenting Complaints:\n${presentingComplaints.trim()}` : "",
        pastIllnessHistory.trim() ? `History of Past Illness:\n${pastIllnessHistory.trim()}` : "",
        clinicalFindings.trim() ? `Clinical Findings:\n${clinicalFindings.trim()}` : "",
        treatmentNotes.trim() ? `Treatment Notes:\n${treatmentNotes.trim()}` : "",
        notes.trim() ? `Additional Notes:\n${notes.trim()}` : "",
      ].filter(Boolean).join("\n\n");

      const saved = await savePrescription({
        id: edit,
        patientId: patient.id,
        doctorId: doctor.id,
        presentingComplaints: presentingComplaints.trim() || undefined,
        pastIllnessHistory: pastIllnessHistory.trim() || undefined,
        clinicalFindings: clinicalFindings.trim() || undefined,
        diagnosis: diagnosis.trim(),
        treatmentNotes: treatmentNotes.trim() || undefined,
        notes: combinedNotes || undefined,
        followUp: followup || undefined,
        medicines: enteredMeds,
      });
      if (labs.length) {
        await saveLabReports(labs.map(report => ({
          ...report,
          prescriptionId: saved.id,
          patient: patient.primary,
          patientId: patient.id,
        })));
      }
      const rxCode = formatPrescriptionId(saved.id, resolveClinicCode(saved.clinicId, clinics, user?.clinicId));
      toast.success(edit ? "Prescription updated" : `Prescription ${rxCode} saved`);
      navigate({ to: "/app/prescriptions" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to save the prescription");
    } finally {
      setIsSaving(false);
    }
  };

  const printRx = () => {
    const displayPatientId = formatPatientId(patient?.id, patient?.raw?.medicalRecordNumber, patient?.raw?.clinicId || user?.clinicId);
    const primaryReason = diagnosis.trim() || presentingComplaints.trim() || "General Consultation";
    printDocument(`
      <h2>${user?.clinic ?? "ClinicFlow"}</h2>
      <div class="muted">Prescription ${edit ? `(${edit})` : ""} · Issued on ${new Date().toLocaleDateString()}</div>
      <div class="card">
        <div class="row"><b>Patient Name</b><span>${patient?.primary ?? "—"} (${displayPatientId})</span></div>
        <div class="row"><b>Consulting Doctor</b><span>${doctor?.primary ?? "—"}</span></div>
        ${presentingComplaints ? `<div class="section"><div class="label">Presenting Complaints</div><div class="val">${presentingComplaints}</div></div>` : ""}
        ${primaryReason ? `<div class="section"><div class="label">Primary Illness / Diagnosis</div><div class="val">${primaryReason}</div></div>` : ""}
        ${pastIllnessHistory ? `<div class="section"><div class="label">History of Past Illness</div><div class="val">${pastIllnessHistory}</div></div>` : ""}
        ${clinicalFindings ? `<div class="section"><div class="label">Clinical Findings</div><div class="val">${clinicalFindings}</div></div>` : ""}
        ${treatmentNotes ? `<div class="section"><div class="label">Treatment Notes / Advice</div><div class="val">${treatmentNotes}</div></div>` : ""}
        ${notes ? `<div class="section"><div class="label">Additional Notes</div><div class="val">${notes}</div></div>` : ""}
        ${followup ? `<div class="row"><b>Follow-up Date</b><span>${followup}</span></div>` : ""}
      </div>
      ${enteredMeds.length > 0 ? `<h3>Prescribed Medicines (Rx)</h3>
      <table>
        <thead>
          <tr>
            <th style="width: 40%">Medicine Name</th>
            <th style="width: 20%">Dosage</th>
            <th style="width: 20%">Frequency</th>
            <th style="width: 20%">Duration</th>
          </tr>
        </thead>
        <tbody>
          ${enteredMeds.map(m => `<tr><td><b>${m.name}</b></td><td>${m.dosage}</td><td>${m.frequency}</td><td>${m.duration}</td></tr>`).join("")}
        </tbody>
      </table>` : ""}
    `, `Prescription ${edit ?? ""}`);
  };

  const copyRx = () => {
    const text = formatPrescriptionCopyText({
      id: edit || "Draft",
      patient: patient?.primary || "Patient",
      doctor: doctor?.primary || user?.name || "Doctor",
      date: new Date().toLocaleDateString(),
      diagnosis,
      followUp: followup,
      medicines: enteredMeds,
      clinicName: user?.clinic,
      presentingComplaints,
      pastIllnessHistory,
      clinicalFindings,
      treatmentNotes,
      additionalNotes: notes,
    });
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(text).then(
        () => toast.success("Copied prescription details to clipboard"),
        () => toast.error("Could not copy to clipboard"),
      );
    } else {
      toast.info("Clipboard access unavailable");
    }
  };

  const shareRx = async () => {
    if (!patient) return;
    let targetPhone = patient.raw?.whatsappPhone?.trim() || "";
    if (!targetPhone) {
      try {
        const fullPatient = await getPatient(patient.id);
        if (fullPatient?.whatsappPhone) {
          targetPhone = fullPatient.whatsappPhone.trim();
        }
      } catch {
        // Ignore
      }
    }
    if (!targetPhone) {
      toast.error("WhatsApp number not found");
      return;
    }
    const parts = [
      `Hi ${patient.primary}, here is your prescription from ${user?.clinic ?? "ClinicFlow"}:`,
      presentingComplaints.trim() ? `Presenting Complaints:\n${presentingComplaints.trim()}` : "",
      pastIllnessHistory.trim() ? `History of Past Illness:\n${pastIllnessHistory.trim()}` : "",
      clinicalFindings.trim() ? `Clinical Findings:\n${clinicalFindings.trim()}` : "",
      `Diagnosis:\n${diagnosis}`,
      treatmentNotes.trim() ? `Treatment Notes:\n${treatmentNotes.trim()}` : "",
      enteredMeds.length > 0 ? `Medicines:\n${enteredMeds.map(m => `• ${m.name} — ${m.dosage} ${m.frequency} × ${m.duration}`).join("\n")}` : "",
      followup ? `Follow-up: ${followup}` : "",
    ].filter(Boolean);
    const msg = parts.join("\n\n");
    sendWhatsApp(targetPhone, msg);
    toast.success(`Opening WhatsApp chat for ${patient.primary}`);
  };

  if (edit) {
    return (
      <>
        <PageHeader
          title="Signed prescription"
          description="Signed prescriptions are immutable. Create a new prescription when treatment changes."
        />
        <Button variant="outline" onClick={() => navigate({ to: "/app/prescriptions" })}>
          Back to prescriptions
        </Button>
      </>
    );
  }

  return (
    <>
      {!isLabMode && !isDoctor ? (
        <>
          <PageHeader title="Prescription access restricted" description="Only doctors can create or edit prescriptions. Use lab mode to attach reports." />
          <Button variant="outline" onClick={() => navigate({ to: "/app/prescriptions" })}>Back to prescriptions</Button>
        </>
      ) : (
      <>
      <PageHeader
        title={edit ? `Edit ${edit}` : isLabMode ? "Add lab report" : "New prescription"}
        description={
          isLabMode
            ? "Attach a lab report to this patient. Doctor is optional."
            : "Compose, sign and share a prescription."
        }
      />
      <div className="grid gap-6 xl:grid-cols-5">
        <form onSubmit={onSubmit} className="xl:col-span-3 min-w-0 space-y-6">
          <fieldset className="space-y-6">
            <section className="rounded-2xl border bg-card p-6 shadow-soft space-y-4">
              <div className="space-y-1.5">
                <Label>Patient <span className="text-destructive">*</span></Label>
                {patientLocked && patient ? (
                  <div className="flex items-center justify-between rounded-xl border bg-muted/40 px-3 py-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-semibold">{patient.primary}</div>
                      <div className="truncate text-xs text-muted-foreground">
                        <span className="font-mono">{patient.id}</span>
                        {patient.secondary ? <> · {patient.secondary}</> : null}
                        {patient.tertiary ? <> · {patient.tertiary}</> : null}
                      </div>
                    </div>
                    <span className="ml-2 rounded-md bg-background px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Locked</span>
                  </div>
                ) : (
                  <EntityPicker options={patientOptions} onSearch={searchPatientOptions} value={patient} onChange={setPatient}
                    placeholder="Search by name, patient ID or phone…" />
                )}
              </div>
              <div className="space-y-1.5">
                <Label>
                  Doctor {isLabMode ? <span className="text-xs text-muted-foreground font-normal">(optional — leave empty if not assigned)</span> : <span className="text-destructive">*</span>}
                </Label>
                <EntityPicker options={doctorOptions} value={doctor} onChange={setDoctor}
                  placeholder={isLabMode ? "Search doctor name (optional)…" : "Search by name, doctor ID or phone…"} />
                {isLabMode && doctor && (
                  <button type="button" onClick={() => setDoctor(null)}
                    className="text-xs text-muted-foreground hover:text-foreground underline underline-offset-2">
                    Clear doctor
                  </button>
                )}
              </div>
              {!isLabMode && (
                <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>Presenting complaints</Label>
                      <span className="text-[10px] text-muted-foreground">Shift+Enter: newline · Enter: submit</span>
                    </div>
                    <Textarea
                      rows={2}
                      className="min-h-[46px] rounded-xl resize-none transition-[height] duration-75"
                      placeholder="e.g. Fever for 3 days, cough, headache..."
                      value={presentingComplaints}
                      onKeyDown={handleKeySubmitOrLine}
                      onInput={e => adjustTextareaHeight(e.currentTarget)}
                      onChange={e => setPresentingComplaints(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>History of past illness</Label>
                      <span className="text-[10px] text-muted-foreground">Shift+Enter: newline · Enter: submit</span>
                    </div>
                    <Textarea
                      rows={2}
                      className="min-h-[46px] rounded-xl resize-none transition-[height] duration-75"
                      placeholder="e.g. Hypertension for 5 years, no known drug allergies..."
                      value={pastIllnessHistory}
                      onKeyDown={handleKeySubmitOrLine}
                      onInput={e => adjustTextareaHeight(e.currentTarget)}
                      onChange={e => setPastIllnessHistory(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>Clinical findings</Label>
                      <span className="text-[10px] text-muted-foreground">Shift+Enter: newline · Enter: submit</span>
                    </div>
                    <Textarea
                      rows={2}
                      className="min-h-[46px] rounded-xl resize-none transition-[height] duration-75"
                      placeholder="e.g. BP 120/80 mmHg, PR 76/min, chest clear..."
                      value={clinicalFindings}
                      onKeyDown={handleKeySubmitOrLine}
                      onInput={e => adjustTextareaHeight(e.currentTarget)}
                      onChange={e => setClinicalFindings(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>Diagnosis <span className="text-destructive">*</span></Label>
                      <span className="text-[10px] text-muted-foreground">Shift+Enter: newline · Enter: submit</span>
                    </div>
                    <Textarea
                      data-testid="prescription-diagnosis"
                      rows={2}
                      className="min-h-[46px] rounded-xl resize-none transition-[height] duration-75 font-medium"
                      placeholder="Enter primary diagnosis / conditions..."
                      value={diagnosis}
                      onKeyDown={handleKeySubmitOrLine}
                      onInput={e => adjustTextareaHeight(e.currentTarget)}
                      onChange={e => setDiagnosis(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <Label>Treatment notes</Label>
                      <span className="text-[10px] text-muted-foreground">Shift+Enter: newline · Enter: submit</span>
                    </div>
                    <Textarea
                      rows={3}
                      className="min-h-[64px] rounded-xl resize-none transition-[height] duration-75"
                      placeholder="Diet advice, precautions, or additional instructions..."
                      value={treatmentNotes}
                      onKeyDown={handleKeySubmitOrLine}
                      onInput={e => adjustTextareaHeight(e.currentTarget)}
                      onChange={e => setTreatmentNotes(e.target.value)}
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label>Follow-up date</Label>
                    <Input type="date" className="h-11 rounded-xl" value={followup} onChange={e => setFollowup(e.target.value)} />
                  </div>
                </>
              )}
            </section>

            {!isLabMode && (
              <section className="rounded-2xl border bg-card p-6 shadow-soft">
                <div className="mb-3 flex items-center justify-between">
                  <h2 className="font-display text-base font-semibold">Medicines</h2>
                  <Button type="button" size="sm" variant="outline" onClick={() => setMeds([...meds, { name: "", dosage: "", frequency: "", duration: "" }])}>
                    <Plus className="mr-1 h-3.5 w-3.5" /> Add medicine
                  </Button>
                </div>
                <div className="space-y-3">
                  {meds.map((m, i) => (
                    <div key={i} className="grid grid-cols-1 gap-2 rounded-xl border bg-muted/30 p-3 md:grid-cols-[2fr_1fr_1.2fr_1fr_auto]">
                      <Input placeholder="Medicine" className="h-10 rounded-lg" value={m.name} onChange={e => update(i, "name", e.target.value)} />
                      <Input placeholder="Dosage" className="h-10 rounded-lg" value={m.dosage} onChange={e => update(i, "dosage", e.target.value)} />
                      <Input placeholder="Frequency" className="h-10 rounded-lg" value={m.frequency} onChange={e => update(i, "frequency", e.target.value)} />
                      <Input placeholder="Duration" className="h-10 rounded-lg" value={m.duration} onChange={e => update(i, "duration", e.target.value)} />
                      <Button type="button" variant="ghost" size="icon"
                        aria-label={`Remove ${m.name || "medicine"}`} title="Remove medicine"
                        onClick={() => setMeds(meds.filter((_, idx) => idx !== i))}>
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </fieldset>

          {/* Access is enforced by the shared route guard and database RLS. */}
          <section className="rounded-2xl border bg-card p-6 shadow-soft">
            <div className="mb-3">
              <h2 className="font-display text-base font-semibold flex items-center gap-2">
                <FlaskConical className="h-4 w-4 text-info" />Lab reports
              </h2>
            </div>

            {labs.length > 0 && (
              <div className="space-y-2 mb-4">
                {labs.map(l => (
                  <div key={l.id} className="flex items-center justify-between rounded-xl border bg-muted/30 px-4 py-3">
                    <div className="min-w-0">
                      <div className="text-sm font-semibold">{l.test}</div>
                      <div className="text-xs text-muted-foreground truncate">
                        {l.fileName ? `📎 ${l.fileName}` : `${l.result} · ref ${l.reference}`} · by {l.uploadedBy}
                      </div>
                    </div>
                    {supabaseConfig.demoMode && (
                      <Button type="button" size="sm" variant="ghost"
                        onClick={async () => {
                          let targetPhone = patient?.raw?.whatsappPhone?.trim() || "";
                          if (!targetPhone && patient?.id) {
                            try {
                              const fullPatient = await getPatient(patient.id);
                              if (fullPatient?.whatsappPhone) {
                                targetPhone = fullPatient.whatsappPhone.trim();
                              }
                            } catch {
                              // Ignore
                            }
                          }
                          if (!targetPhone) {
                            toast.error("WhatsApp number not found");
                            return;
                          }
                          sendWhatsApp(targetPhone, `Lab report — ${l.test}: ${l.result} (ref ${l.reference})`);
                          toast.success(`Opening WhatsApp chat for ${patient?.primary ?? "patient"}`);
                        }}>
                        <Send className="mr-1 h-3.5 w-3.5" />WhatsApp
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            )}

            <div className="rounded-xl border bg-muted/20 p-3 space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Create structured report</div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Input placeholder="Test name" className="h-10 rounded-lg" value={newLab.test} onChange={e => setNewLab({ ...newLab, test: e.target.value })} />
                <Input placeholder="Result" className="h-10 rounded-lg" value={newLab.result} onChange={e => setNewLab({ ...newLab, result: e.target.value })} />
                <Input placeholder="Reference range" className="h-10 rounded-lg" value={newLab.reference} onChange={e => setNewLab({ ...newLab, reference: e.target.value })} />
                <Input placeholder="Notes" className="h-10 rounded-lg" value={newLab.notes} onChange={e => setNewLab({ ...newLab, notes: e.target.value })} />
              </div>
              <div className="pt-2">
                <div className="text-xs font-medium text-muted-foreground mb-1.5 flex items-center gap-1.5">
                  <Paperclip className="h-3.5 w-3.5" /> Attach lab report file (optional — PDF, Image)
                </div>
                {attachedFile ? (
                  <div className="flex items-center justify-between rounded-lg border bg-background px-3 py-2 text-sm">
                    <span className="truncate text-xs font-medium">📎 {attachedFile.name} ({attachedFile.size})</span>
                    <Button type="button" variant="ghost" size="sm" className="h-7 px-2 text-destructive" onClick={() => setAttachedFile(null)}>
                      <X className="h-3.5 w-3.5" /> Remove
                    </Button>
                  </div>
                ) : (
                  <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-muted-foreground/30 bg-muted/10 px-4 py-2.5 text-xs text-muted-foreground hover:bg-muted/30 transition">
                    <Upload className="h-3.5 w-3.5" />
                    <span>Upload report file (PDF, PNG, JPG)</span>
                    <input type="file" accept=".pdf,image/png,image/jpeg" className="hidden" onChange={handleLabFileUpload} />
                  </label>
                )}
              </div>
              <Button type="button" size="sm" onClick={addLab}><Plus className="mr-1 h-3.5 w-3.5" />Add lab report</Button>
            </div>
          </section>

          <div className="flex gap-2">
            <Button type="button" variant="outline" className="flex-1"
              onClick={() => navigate(patientLocked && patient ? { to: "/app/patients/$id", params: { id: patient.id } } : { to: "/app/prescriptions" })}>
              Cancel
            </Button>
            {isLabMode
              ? <Button type="submit" className="flex-1" disabled={isSaving}>
                  {isSaving ? "Saving..." : "Save lab report"}
                </Button>
              : <Button type="submit" className="flex-1" disabled={isSaving}>
                  {isSaving ? "Saving..." : edit ? "Save demo changes" : "Save & sign"}
                </Button>}
          </div>
        </form>

        {/* Preview */}
        <aside className="xl:col-span-2">
          <div className="xl:sticky xl:top-24 rounded-2xl border bg-card p-6 shadow-card">
            <div className="flex items-center gap-3 border-b pb-4">
              <div className="grid h-12 w-12 place-items-center rounded-xl bg-gradient-to-br from-primary to-info text-primary-foreground">
                <Activity className="h-5 w-5" strokeWidth={2.5} />
              </div>
              <div>
                <div className="font-display text-base font-bold">{user?.clinic}</div>
                <div className="text-xs text-muted-foreground">Prescription preview</div>
              </div>
            </div>
            <div className="mt-4 grid grid-cols-2 gap-3 text-xs">
              <div><div className="text-muted-foreground">Patient</div><div className="font-semibold">{patient?.primary ?? "—"}</div></div>
              <div><div className="text-muted-foreground">Patient ID</div><div className="font-mono font-semibold text-primary">{patient ? formatPatientId(patient.id, patient.raw?.medicalRecordNumber, patient.raw?.clinicId || user?.clinicId) : "—"}</div></div>
              <div><div className="text-muted-foreground">Age / Gender</div><div>{patient?.secondary ?? "—"}</div></div>
              <div><div className="text-muted-foreground">Date</div><div>{new Date().toISOString().slice(0, 10)}</div></div>
            </div>
            {presentingComplaints && (
              <div className="mt-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Presenting Complaints</div>
                <div className="mt-1 whitespace-pre-wrap text-sm">{presentingComplaints}</div>
              </div>
            )}
            {pastIllnessHistory && (
              <div className="mt-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">History of Past Illness</div>
                <div className="mt-1 whitespace-pre-wrap text-sm">{pastIllnessHistory}</div>
              </div>
            )}
            {clinicalFindings && (
              <div className="mt-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Clinical Findings</div>
                <div className="mt-1 whitespace-pre-wrap text-sm">{clinicalFindings}</div>
              </div>
            )}
            <div className="mt-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Diagnosis</div>
              <div className="mt-1 whitespace-pre-wrap text-sm font-medium">{diagnosis || "—"}</div>
            </div>
            {treatmentNotes && (
              <div className="mt-4">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Treatment Notes</div>
                <div className="mt-1 whitespace-pre-wrap text-sm">{treatmentNotes}</div>
              </div>
            )}
            <div className="mt-4">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Rx</div>
              {enteredMeds.length > 0 ? (
                <ol className="mt-1 space-y-1.5 text-sm">
                  {enteredMeds.map((m, i) => (
                    <li key={i} className="rounded-lg bg-muted/40 px-3 py-2">
                      <div className="font-semibold">{m.name || "—"}</div>
                      <div className="text-xs text-muted-foreground">{m.dosage} · {m.frequency} · {m.duration}</div>
                    </li>
                  ))}
                </ol>
              ) : (
                <div className="mt-1 text-xs text-muted-foreground">No medicines added (optional)</div>
              )}
            </div>
            {followup && <div className="mt-3 text-sm"><span className="text-muted-foreground">Follow-up:</span> <span className="font-semibold">{followup}</span></div>}
            <div className="mt-6 flex gap-2">
              <Button type="button" variant="outline" size="sm" className="flex-1" onClick={printRx} title="Open printer page">
                <Printer className="mr-1 h-3.5 w-3.5" />Print
              </Button>
              <Button type="button" variant="outline" size="sm" className="flex-1" onClick={copyRx} title="Copy prescription details">
                <Copy className="mr-1 h-3.5 w-3.5" />Copy
              </Button>
              {supabaseConfig.demoMode && (
                <Button type="button" size="sm" className="flex-1" onClick={shareRx}>
                  <Send className="mr-1 h-3.5 w-3.5" />WhatsApp
                </Button>
              )}
            </div>
          </div>
        </aside>
      </div>
      </>
      )}
    </>
  );
}
