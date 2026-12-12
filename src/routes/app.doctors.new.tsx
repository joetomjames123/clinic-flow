import * as React from "react";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { FileUploader } from "@/components/forms/file-uploader";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useWorkspaceData } from "@/lib/workspace-data";
import { useAuth } from "@/lib/auth";
import { toast } from "sonner";
import { ShieldCheck, AlertTriangle, CheckCircle2, Check, Copy, Mail } from "lucide-react";
import { generateMailtoUrl, generateGmailComposeUrl } from "@/lib/email-service";

export const Route = createFileRoute("/app/doctors/new")({ component: NewDoctor });

const FIELD_SPAN_CLASS: Record<2 | 3 | 4 | 6, string> = {
  2: "md:col-span-2",
  3: "md:col-span-3",
  4: "md:col-span-4",
  6: "md:col-span-6",
};

function Field({ label, span = 6, children }: { label: string; span?: 2 | 3 | 4 | 6; children: React.ReactNode }) {
  return (
    <div className={`${FIELD_SPAN_CLASS[span]} space-y-1.5`}>
      <Label className="text-xs font-semibold text-muted-foreground">{label}</Label>
      {children}
    </div>
  );
}

function NewDoctor() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { createDoctor, clinics } = useWorkspaceData();
  const [hospitalId, setHospitalId] = React.useState(clinics[0]?.id || "");
  const [name, setName] = React.useState("");
  const [specialty, setSpecialty] = React.useState("");
  const [gender, setGender] = React.useState<"female" | "male" | "other" | "">("");
  const [qualification, setQualification] = React.useState("");
  const [medicalRegistrationNumber, setMedicalRegistrationNumber] = React.useState("");
  const [experienceYears, setExperienceYears] = React.useState("");
  const [phone, setPhone] = React.useState("");
  const [email, setEmail] = React.useState("");
  const [consultationFee, setConsultationFee] = React.useState("");
  const [workingHours, setWorkingHours] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [photo, setPhoto] = React.useState<File | null>(null);
  const [saving, setSaving] = React.useState(false);
  
  const [createdStaffInfo, setCreatedStaffInfo] = React.useState<{
    roleTitle: string;
    staffName: string;
    staffEmail: string;
    setupUrl?: string;
    emailSent?: boolean;
    emailId?: string;
    emailError?: string;
  } | null>(null);
  const [copiedLink, setCopiedLink] = React.useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !phone.trim() || !email.trim() || !qualification.trim()) {
      toast.error("Name, phone number, email, and qualification are required");
      return;
    }
    if (user?.role === "super_admin" && !hospitalId) {
      toast.error("Please select a clinic to assign the doctor to");
      return;
    }
    const parsedExperience = experienceYears.trim() === "" ? undefined : Number(experienceYears);
    if (parsedExperience !== undefined && (!Number.isFinite(parsedExperience) || parsedExperience < 0 || parsedExperience > 80)) {
      toast.error("Experience must be between 0 and 80 years");
      return;
    }
    const parsedConsultationFee = consultationFee.trim() === "" ? undefined : Number(consultationFee);
    if (parsedConsultationFee !== undefined && (!Number.isFinite(parsedConsultationFee) || parsedConsultationFee < 0)) {
      toast.error("Consultation fee cannot be negative");
      return;
    }

    setSaving(true);
    try {
      const res = await createDoctor({
        name: name.trim(),
        specialty: specialty.trim() || undefined,
        email: email.trim(),
        phone: phone.trim(),
        gender: gender || undefined,
        qualification: qualification.trim(),
        medicalRegistrationNumber: medicalRegistrationNumber.trim() || undefined,
        experienceYears: parsedExperience,
        consultationFee: parsedConsultationFee,
        workingHours: workingHours.trim() || undefined,
        notes: notes.trim() || undefined,
        photo,
        hospitalId: user?.role === "super_admin" ? hospitalId : undefined,
      });
      const doctor = res.data;
      if (doctor.photoWarning) toast.warning(doctor.photoWarning);
      
      setCreatedStaffInfo({
        roleTitle: "Doctor",
        staffName: doctor.name,
        staffEmail: doctor.email,
        setupUrl: res.setupUrl,
        emailSent: res.emailSent,
        emailId: res.emailId,
        emailError: res.emailError,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Unable to invite doctor");
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <PageHeader title="Add doctor" description="Invite a new practitioner to your clinic." />
      <form onSubmit={submit} className="grid gap-6 lg:grid-cols-3">
        <div className="lg:col-span-2 min-w-0 space-y-6">
          <section className="rounded-2xl border bg-card p-6 shadow-soft">
            <div className="mb-4">
              <h2 className="font-display text-base font-semibold">Doctor details</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">Required information to invite the doctor and send their login setup link.</p>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
              <Field label="Full name *" span={3}>
                <Input required className="h-11 rounded-xl" placeholder="Dr. Amelia Chen" value={name} onChange={event => setName(event.target.value)} />
              </Field>
              <Field label="Phone number *" span={3}>
                <Input required type="tel" className="h-11 rounded-xl" placeholder="+91 98765 43210" value={phone} onChange={event => setPhone(event.target.value)} />
              </Field>
              <Field label="Email (login ID) *" span={3}>
                <Input required type="email" value={email} onChange={e => setEmail(e.target.value)} className="h-11 rounded-xl" placeholder="amelia@clinic.com" />
              </Field>
              <Field label="Qualification *" span={3}>
                <Input required value={qualification} onChange={event => setQualification(event.target.value)} className="h-11 rounded-xl" placeholder="MBBS, MD" />
              </Field>
              {user?.role === "super_admin" && (
                <Field label="Assign to Clinic / Hospital *" span={6}>
                  <Select value={hospitalId} onValueChange={setHospitalId}>
                    <SelectTrigger className="h-11 rounded-xl">
                      <SelectValue placeholder="Select Clinic" />
                    </SelectTrigger>
                    <SelectContent>
                      {clinics.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name} ({c.city || c.id})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              )}
            </div>
          </section>

          <section className="rounded-2xl border bg-card p-6 shadow-soft">
            <div className="mb-4">
              <h2 className="font-display text-base font-semibold">Additional practice details (Optional)</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">Fill only if needed. Unset consultation fee defaults to ₹0 when importing medicines.</p>
            </div>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-6">
              <Field label="Specialty (optional)" span={3}>
                <Input className="h-11 rounded-xl" placeholder="General Medicine" value={specialty} onChange={event => setSpecialty(event.target.value)} />
              </Field>
              <Field label="Gender (optional)" span={3}>
                <Select value={gender} onValueChange={value => setGender(value as typeof gender)}>
                  <SelectTrigger className="h-11 rounded-xl"><SelectValue placeholder="Select" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="male">Male</SelectItem>
                    <SelectItem value="female">Female</SelectItem>
                    <SelectItem value="other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="Medical registration No. (optional)" span={3}>
                <Input value={medicalRegistrationNumber} onChange={event => setMedicalRegistrationNumber(event.target.value)} className="h-11 rounded-xl" placeholder="MCI-123456" />
              </Field>
              <Field label="Experience in years (optional)" span={3}>
                <Input min={0} max={80} type="number" value={experienceYears} onChange={event => setExperienceYears(event.target.value)} className="h-11 rounded-xl" placeholder="e.g. 5" />
              </Field>
              <Field label="Consultation fee (₹) (optional)" span={3}>
                <Input min={0} max={10000000} step="0.01" value={consultationFee} onChange={event => setConsultationFee(event.target.value)} type="number" className="h-11 rounded-xl" placeholder="0 (leave blank if not set)" />
              </Field>
              <Field label="Working hours (optional)" span={3}>
                <Input value={workingHours} onChange={event => setWorkingHours(event.target.value)} className="h-11 rounded-xl" placeholder="9:00 AM – 5:00 PM" />
              </Field>
              <Field label="Notes (optional)" span={6}>
                <Textarea value={notes} onChange={event => setNotes(event.target.value)} maxLength={2000} rows={2} className="rounded-xl" placeholder="Available on weekends, etc." />
              </Field>
            </div>
          </section>
        </div>

        <aside className="space-y-6">
          <section className="rounded-2xl border bg-card p-6 shadow-soft">
            <h2 className="mb-3 font-display text-base font-semibold">Doctor photo (optional)</h2>
            <FileUploader label="Upload photo" accept="image/jpeg,image/png" hint="JPG or PNG · up to 5 MB" maxSizeBytes={5 * 1024 * 1024} onFile={setPhoto} />
          </section>
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="flex-1 h-11" onClick={() => navigate({ to: "/app/doctors" })}>Cancel</Button>
            <Button type="submit" className="flex-1 h-11" disabled={saving}>{saving ? "Inviting..." : "Invite doctor"}</Button>
          </div>
        </aside>
      </form>

      {/* Staff Created / Setup Link Dialog */}
      <Dialog open={Boolean(createdStaffInfo)} onOpenChange={(open) => { if (!open) { setCreatedStaffInfo(null); navigate({ to: "/app/doctors" }); } }}>
        <DialogContent className="max-w-xl sm:max-w-xl w-[95vw]">
          <DialogHeader>
            <DialogTitle className={`flex items-center gap-2 ${createdStaffInfo?.emailError ? "text-amber-600" : "text-emerald-600"}`}>
              {createdStaffInfo?.emailError ? (
                <>
                  <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0" /> <span>Doctor Invited (Email Delivery Action Required)</span>
                </>
              ) : (
                <>
                  <ShieldCheck className="h-5 w-5 shrink-0" /> <span>Doctor Invited &amp; Invitation Delivered</span>
                </>
              )}
            </DialogTitle>
            <DialogDescription className="space-y-2 pt-2 text-left">
              <p>
                <strong>{createdStaffInfo?.staffName}</strong> has been added as a {createdStaffInfo?.roleTitle}.
              </p>
              {createdStaffInfo?.emailError ? (
                <div className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-destructive">
                  <div className="flex items-start gap-2 font-medium text-xs">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                    <span className="break-words">Email service alert: <strong>{createdStaffInfo.emailError}</strong></span>
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground leading-relaxed">
                    The automated email could not be delivered. Ensure RESEND_API_KEY and a verified EMAIL_FROM are configured in server settings. In the meantime, you can manually copy and share the setup link below.
                  </p>
                </div>
              ) : (
                <div className="rounded-xl border border-emerald-500/30 bg-emerald-50/50 p-3 text-emerald-950 dark:bg-emerald-950/20 dark:text-emerald-200">
                  <div className="flex items-center gap-2 font-medium text-xs">
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                    <span>Invitation email sent successfully to: <strong>{createdStaffInfo?.staffEmail}</strong></span>
                  </div>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    Confirmed by Resend{createdStaffInfo?.emailId ? ` (ID: ${createdStaffInfo.emailId})` : ""}. The user has been sent their 24-hour setup link to activate their account.
                  </p>
                </div>
              )}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2 text-left">
            <div className="flex items-center justify-between">
              <Label className="text-xs font-semibold text-muted-foreground">24-Hour Password Generation Link</Label>
              <span className="text-[11px] font-semibold text-amber-600 bg-amber-50 dark:bg-amber-950/30 px-2 py-0.5 rounded-full">
                Valid for 24 Hours
              </span>
            </div>
            <div className="flex items-center gap-2">
              <Input
                readOnly
                value={createdStaffInfo?.setupUrl ?? ""}
                className="h-10 font-mono text-xs bg-muted/50 rounded-xl"
              />
              <Button type="button" size="sm" onClick={() => {
                if (createdStaffInfo?.setupUrl) {
                  navigator.clipboard.writeText(createdStaffInfo.setupUrl);
                  setCopiedLink(true);
                  toast.success("Link copied!");
                  setTimeout(() => setCopiedLink(false), 2000);
                }
              }} className="shrink-0 gap-1.5">
                {copiedLink ? <Check className="h-4 w-4 text-emerald-400" /> : <Copy className="h-4 w-4" />}
                {copiedLink ? "Copied" : "Copy Link"}
              </Button>
            </div>
          </div>

          <DialogFooter className="flex-col sm:flex-row sm:items-center sm:justify-end gap-2 pt-2">
            {createdStaffInfo?.setupUrl && (
              <>
                <Button
                  variant="outline"
                  type="button"
                  className="w-full sm:w-auto text-xs sm:text-sm"
                  onClick={() => window.open(createdStaffInfo.setupUrl, "_blank")}
                >
                  Open Setup Link in New Tab
                </Button>
                <Button
                  variant="outline"
                  type="button"
                  className="w-full sm:w-auto text-xs sm:text-sm gap-1.5"
                  onClick={() => {
                    const clinic = clinics.find((c) => c.id === hospitalId) || clinics.find((c) => c.id === user?.clinicId) || clinics[0];
                    const gmailUrl = generateGmailComposeUrl({
                      recipientEmail: createdStaffInfo.staffEmail,
                      recipientName: createdStaffInfo.staffName,
                      roleTitle: createdStaffInfo.roleTitle || "Doctor",
                      clinicName: clinic?.name || "ClinicFlow Partner Clinic",
                      clinicId: clinic?.id,
                      clinicAddress: clinic?.address,
                      clinicCity: clinic?.city,
                      clinicPhone: clinic?.phone,
                      clinicEmail: clinic?.email,
                      setupUrl: createdStaffInfo.setupUrl || "",
                    });
                    window.open(gmailUrl, "_blank");
                    toast.success(`Opening Gmail compose for ${createdStaffInfo.staffEmail}`);
                  }}
                >
                  <Mail className="h-4 w-4" />
                  Send Invite to User's Email
                </Button>
              </>
            )}
            <Button onClick={() => { setCreatedStaffInfo(null); navigate({ to: "/app/doctors" }); }} className="w-full sm:w-auto text-xs sm:text-sm">
              Go to Doctors List
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
