import { useState } from 'react';
import type { VendorBookingSummary } from '@shared';
import { uploadGuestBookingPaymentProof } from '../../api/vendorDashboardBookings';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';

type Props = { token: string; tenantSlug: string; booking: VendorBookingSummary; onUploaded: (booking: VendorBookingSummary) => void };
export function GuestPaymentProofForm({ token, tenantSlug, booking, onUploaded }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [reference, setReference] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function upload() {
    if (!file || !reference.trim() || busy) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size < 1 || file.size > 8 * 1024 * 1024) { setError('Choose a JPEG, PNG or WebP image up to 8 MB.'); return; }
    setBusy(true); setError('');
    try { const result = await uploadGuestBookingPaymentProof(token, tenantSlug, booking.id, file, reference.trim()); onUploaded(result.booking); }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to attach payment proof.'); }
    finally { setBusy(false); }
  }
  return <div className="ops-stack"><p>Attach the guest’s payment proof for review. Uploading does not verify payment.</p>
    {booking.pendingExpiresAt ? <p>Payment deadline: {new Date(booking.pendingExpiresAt).toLocaleString()}</p> : null}
    <label>Payment reference<Input value={reference} onChange={event => setReference(event.target.value)} disabled={busy} maxLength={200} /></label>
    <label>Payment proof<Input type="file" accept="image/jpeg,image/png,image/webp" onChange={event => setFile(event.target.files?.[0] || null)} disabled={busy} /></label>
    {error ? <p role="alert">{error}</p> : null}
    <Button type="button" variant="outline" disabled={busy || !file || !reference.trim()} onClick={() => void upload()}>{busy ? 'Uploading…' : 'Attach payment proof'}</Button>
  </div>;
}
