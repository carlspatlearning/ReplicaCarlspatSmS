"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Pencil, Plus, Trash2 } from "lucide-react";
import { api, ApiResponse } from "@/lib/api";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert } from "@/components/ui/alert";
import { Dialog } from "@/components/ui/dialog";
import { Table, THead, TBody, TR, TH, TD } from "@/components/ui/table";

interface SubjectRow {
  id: string;
  name: string;
  code: string;
  _count: { classSubjects: number; scores: number; resources: number };
}

export default function SubjectsPage() {
  const [subjects, setSubjects] = useState<SubjectRow[]>([]);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingSubject, setEditingSubject] = useState<SubjectRow | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<SubjectRow | null>(null);
  const [message, setMessage] = useState<{ type: "success" | "destructive"; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ name: "", code: "" });

  const load = useCallback(() => {
    api.get<ApiResponse<SubjectRow[]>>("/subjects").then((r) => setSubjects(r.data)).catch(() => null);
  }, []);
  useEffect(load, [load]);

  function openAddDialog() {
    setEditingSubject(null);
    setForm({ name: "", code: "" });
    setDialogOpen(true);
  }

  function openEditDialog(subject: SubjectRow) {
    setEditingSubject(subject);
    setForm({ name: subject.name, code: subject.code });
    setDialogOpen(true);
  }

  async function saveSubject(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      const payload = { name: form.name.trim(), code: form.code.trim().toUpperCase() };
      if (editingSubject) {
        await api.put(`/subjects/${editingSubject.id}`, payload);
      } else {
        await api.post("/subjects", payload);
      }
      setDialogOpen(false);
      setEditingSubject(null);
      setForm({ name: "", code: "" });
      setMessage({ type: "success", text: editingSubject ? "Subject updated" : "Subject created" });
      load();
    } catch (err) {
      setMessage({ type: "destructive", text: err instanceof Error ? err.message : "Failed" });
    } finally {
      setSaving(false);
    }
  }

  async function deleteSubject() {
    if (!confirmDelete) return;
    setSaving(true);
    try {
      await api.delete(`/subjects/${confirmDelete.id}`);
      setMessage({ type: "success", text: `${confirmDelete.name} deleted` });
      setConfirmDelete(null);
      load();
    } catch (err) {
      setMessage({ type: "destructive", text: err instanceof Error ? err.message : "Could not delete subject" });
      setConfirmDelete(null);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl">
      <PageHeader title="Subjects" description="Subjects offered across the school">
        <Button onClick={openAddDialog}>
          <Plus className="h-4 w-4" /> Add Subject
        </Button>
      </PageHeader>

      {message && <Alert variant={message.type} className="mb-4">{message.text}</Alert>}

      <Table>
        <THead><TR><TH>Subject</TH><TH>Code</TH><TH className="text-center">Classes</TH><TH className="text-right">Actions</TH></TR></THead>
        <TBody>
          {subjects.map((s) => (
            <TR key={s.id}>
              <TD className="font-medium">{s.name}</TD>
              <TD className="font-mono text-xs">{s.code}</TD>
              <TD className="text-center">{s._count.classSubjects}</TD>
              <TD className="text-right">
                <div className="inline-flex gap-2">
                  <Button variant="outline" size="sm" onClick={() => openEditDialog(s)}>
                    <Pencil className="h-3.5 w-3.5" /> Edit
                  </Button>
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={saving || s._count.classSubjects + s._count.scores + s._count.resources > 0}
                    title={s._count.classSubjects + s._count.scores + s._count.resources > 0
                      ? "Delete disabled to protect linked class assignments, scores, and resources"
                      : "Delete subject"}
                    onClick={() => setConfirmDelete(s)}
                  >
                    <Trash2 className="h-3.5 w-3.5" /> Delete
                  </Button>
                </div>
              </TD>
            </TR>
          ))}
        </TBody>
      </Table>

      <Dialog
        open={dialogOpen}
        onClose={() => { setDialogOpen(false); setEditingSubject(null); }}
        title={editingSubject ? "Edit subject" : "Add subject"}
      >
        <form onSubmit={saveSubject} className="space-y-4">
          <div>
            <Label htmlFor="subname">Subject name</Label>
            <Input id="subname" required value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
          </div>
          <div>
            <Label htmlFor="subcode">Code (2–8 letters)</Label>
            <Input id="subcode" required minLength={2} maxLength={8} placeholder="ENG" value={form.code} onChange={(e) => setForm((f) => ({ ...f, code: e.target.value }))} />
          </div>
          <Button type="submit" className="w-full" disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {editingSubject ? "Save changes" : "Create subject"}
          </Button>
        </form>
      </Dialog>

      <Dialog open={Boolean(confirmDelete)} onClose={() => setConfirmDelete(null)} title="Delete subject?">
        <div className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Delete <strong>{confirmDelete?.name}</strong> ({confirmDelete?.code})? This only proceeds when the subject has no class assignments, recorded scores, or linked learning resources.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirmDelete(null)} disabled={saving}>Cancel</Button>
            <Button variant="destructive" onClick={deleteSubject} disabled={saving}>
              {saving && <Loader2 className="h-4 w-4 animate-spin" />} Delete subject
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
