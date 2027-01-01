'use client';

import Link from 'next/link';
import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@/hooks/use-auth';
import { canSendMessages } from '@/lib/auth/roles';
import { cn } from '@/lib/utils';
import type { Contact, Deal, ContactNote, Tag } from '@/types';
import {
  Phone,
  Mail,
  Copy,
  Check,
  User,
  Tag as TagIcon,
  DollarSign,
  StickyNote,
  Plus,
  X,
  ExternalLink,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ScrollArea } from '@/components/ui/scroll-area';
import { format } from 'date-fns';
import { useLocale, useTranslations } from 'next-intl';
import { getDateLocale } from '@/i18n/date-locale';
import { contactHandle } from '@/lib/whatsapp/wa-identity';
import { addContactTag, deleteContactTag } from '@/lib/contacts/tag-api';
import { CrmLeadPanel } from './crm-lead-panel';
import { CrmQuotationPanel } from './crm-quotation-panel';

interface ContactSidebarProps {
  contact: Contact | null;
  conversationId?: string | null;
}

export function ContactSidebar({ contact, conversationId }: ContactSidebarProps) {
  const tSidebar = useTranslations('Inbox.sidebar');
  const dateLocale = getDateLocale(useLocale());
  const tThread = useTranslations('Inbox.messageThread');

  const { accountId, accountRole } = useAuth();
  const canManageContactTags = accountRole
    ? canSendMessages(accountRole)
    : false;
  const [copied, setCopied] = useState(false);
  const [deals, setDeals] = useState<Deal[]>([]);
  const [notes, setNotes] = useState<ContactNote[]>([]);
  const [tags, setTags] = useState<(Tag & { contact_tag_id: string })[]>([]);
  const [allTags, setAllTags] = useState<Tag[]>([]);
  const [savingTags, setSavingTags] = useState(false);
  const [newNote, setNewNote] = useState('');
  const [addingNote, setAddingNote] = useState(false);
  const [doNotCall, setDoNotCall] = useState(false);
  const [isVip, setIsVip] = useState(false);
  const [savingCallPrefs, setSavingCallPrefs] = useState(false);

  const fetchContactData = useCallback(async () => {
    if (!contact) return;

    const res = await fetch(
      `/api/contacts/${encodeURIComponent(contact.id)}`,
      { cache: 'no-store' }
    );
    if (!res.ok) return;
    const body = (await res.json()) as {
      contact?: { do_not_call?: boolean; is_vip?: boolean };
      deals?: Deal[];
      notes?: ContactNote[];
      allTags?: Tag[];
      tags?: Tag[];
    };
    if (body.contact) {
      setDoNotCall(Boolean(body.contact.do_not_call));
      setIsVip(Boolean(body.contact.is_vip));
    }
    if (body.deals) setDeals(body.deals);
    if (body.notes) setNotes(body.notes);
    if (body.allTags) setAllTags(body.allTags);
    if (body.tags) {
      setTags(
        body.tags.map((t) => ({
          ...t,
          contact_tag_id: t.id,
        }))
      );
    }
  }, [contact]);

  // Load on contact change. setContactData/setTags run inside async
  // Supabase callbacks, not synchronously in the effect body.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    fetchContactData();
  }, [fetchContactData]);

  const handleToggleTag = useCallback(
    async (tagId: string) => {
      if (!contact || savingTags) return;
      const assignedTag = tags.find((tag) => tag.id === tagId);
      setSavingTags(true);
      try {
        if (assignedTag) await deleteContactTag(contact.id, tagId);
        else await addContactTag(contact.id, tagId);
        await fetchContactData();
      } catch (error) {
        console.error('Failed to update contact tags from inbox:', error);
        toast.error(
          error instanceof Error ? error.message : tSidebar('tagUpdateFailed')
        );
      } finally {
        setSavingTags(false);
      }
    },
    [contact, fetchContactData, savingTags, tags, tSidebar]
  );

  const handleCopyPhone = useCallback(async () => {
    // Copies whatever the row displays — a BSUID-only contact has no
    // phone number to copy, but its @username still identifies them.
    const handle = contact ? contactHandle(contact) : '';
    if (!handle) return;
    await navigator.clipboard.writeText(handle);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
    // Dep is the whole `contact` object (not `contact?.phone`) so the
    // React Compiler's inference agrees with the manual dep list —
    // fixes the `preserve-manual-memoization` lint error.
  }, [contact]);

  const handleAddNote = useCallback(async () => {
    if (!contact || !newNote.trim()) return;
    if (!accountId) return;
    setAddingNote(true);

    const res = await fetch(
      `/api/contacts/${encodeURIComponent(contact.id)}/notes`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note_text: newNote.trim() }),
      }
    );
    if (res.ok) {
      const body = (await res.json()) as { note?: ContactNote };
      if (body.note) setNotes((prev) => [body.note!, ...prev]);
      setNewNote('');
    }
    setAddingNote(false);
  }, [contact, newNote, accountId]);

  if (!contact) {
    return (
      <div className="border-border bg-card flex h-full w-70 items-center justify-center border-l">
        <p className="text-muted-foreground text-sm">
          {tThread('selectConversation')}
        </p>
      </div>
    );
  }

  const displayName = contact.name || contactHandle(contact);
  const initials = displayName.charAt(0).toUpperCase();

  return (
    <div className="border-border bg-background flex h-full w-72 flex-col border-l">
      <ScrollArea className="flex-1">
        <div className="p-4">
          {/* Contact Info */}
          <div className="flex flex-col items-center text-center">
            <div className="bg-muted text-foreground flex h-14 w-14 items-center justify-center rounded-full text-lg font-semibold">
              {contact.avatar_url ? (
                <img
                  src={contact.avatar_url}
                  alt={displayName}
                  className="h-14 w-14 rounded-full object-cover"
                />
              ) : (
                initials
              )}
            </div>
            <h3 className="text-foreground mt-2.5 text-sm font-semibold">
              {displayName}
            </h3>
            {contact.company && (
              <p className="text-muted-foreground text-xs">{contact.company}</p>
            )}
            <Link
              href={`/contacts?search=${encodeURIComponent(contact.phone || displayName)}`}
              className="border-border bg-background text-foreground hover:bg-muted mt-2.5 inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors"
            >
              <ExternalLink className="h-3 w-3" />
              Open contact
            </Link>
          </div>

          {/* Phone */}
          <div className="mt-4 space-y-2">
            <button
              onClick={handleCopyPhone}
              style={{ cursor: 'pointer' }}
              className="text-muted-foreground hover:bg-muted flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors"
            >
              <Phone className="text-muted-foreground h-4 w-4" />
              <span className="flex-1 text-left">{contactHandle(contact)}</span>
              {copied ? (
                <Check className="text-primary h-3 w-3" />
              ) : (
                <Copy className="text-muted-foreground h-3 w-3" />
              )}
            </button>

            {contact.email && (
              <div className="text-muted-foreground flex items-center gap-2 rounded-lg px-3 py-2 text-sm">
                <Mail className="text-muted-foreground h-4 w-4" />
                <span className="truncate">{contact.email}</span>
              </div>
            )}
          </div>

          {/* Divider */}
          <div className="border-border my-4 border-t" />

          {/* Tags */}
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="text-muted-foreground flex items-center gap-2 px-1 text-xs font-medium tracking-wider uppercase">
                <TagIcon className="h-3 w-3" />
                {tSidebar('tags')}
              </div>
              {canManageContactTags && (
                <DropdownMenu>
                  <DropdownMenuTrigger
                    disabled={savingTags}
                    style={{ cursor: savingTags ? 'not-allowed' : 'pointer' }}
                    className="text-primary hover:bg-primary/10 inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors disabled:opacity-50"
                  >
                    <Plus className="h-3 w-3" />
                    {tSidebar('addTags')}
                  </DropdownMenuTrigger>
                  <DropdownMenuContent
                    align="end"
                    className="border-border bg-popover w-56"
                  >
                    <DropdownMenuGroup>
                      <DropdownMenuLabel className="text-muted-foreground text-xs">
                        {tSidebar('availableTags')}
                      </DropdownMenuLabel>
                      {allTags.length === 0 ? (
                        <DropdownMenuItem
                          disabled
                          className="text-muted-foreground text-xs"
                        >
                          {tSidebar('noAvailableTags')}
                        </DropdownMenuItem>
                      ) : (
                        allTags.map((tag) => (
                          <DropdownMenuCheckboxItem
                            key={tag.id}
                            checked={tags.some(
                              (assigned) => assigned.id === tag.id
                            )}
                            onCheckedChange={() => void handleToggleTag(tag.id)}
                            disabled={savingTags}
                            style={{
                              cursor: savingTags ? 'default' : 'pointer',
                            }}
                            className="text-popover-foreground text-sm"
                          >
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: tag.color }}
                            />
                            <span className="truncate">{tag.name}</span>
                          </DropdownMenuCheckboxItem>
                        ))
                      )}
                    </DropdownMenuGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              {tags.length === 0 ? (
                <p className="text-muted-foreground px-1 text-xs">
                  {tSidebar('noTags')}
                </p>
              ) : (
                tags.map((tag) => (
                  <span
                    key={tag.contact_tag_id}
                    className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: `${tag.color}20`,
                      color: tag.color,
                    }}
                  >
                    <span>{tag.name}</span>
                    {canManageContactTags && (
                      <button
                        type="button"
                        aria-label={tSidebar('removeTag', { tag: tag.name })}
                        title={tSidebar('removeTag', { tag: tag.name })}
                        onClick={() => void handleToggleTag(tag.id)}
                        disabled={savingTags}
                        style={{ cursor: savingTags ? 'default' : 'pointer' }}
                        className="rounded-full opacity-70 transition-opacity hover:opacity-100 disabled:opacity-40"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </span>
                ))
              )}
            </div>
          </div>

          {conversationId && (
            <>
              <div className="border-border my-4 border-t" />
              <CrmLeadPanel conversationId={conversationId} />
              <div className="border-border my-4 border-t" />
              <CrmQuotationPanel conversationId={conversationId} />
            </>
          )}

          {/* Divider */}
          <div className="border-border my-4 border-t" />

          {/* Active Deals */}
          <div>
            <div className="text-muted-foreground flex items-center gap-2 px-1 text-xs font-medium tracking-wider uppercase">
              <DollarSign className="h-3 w-3" />
              {tSidebar('deals')}
            </div>
            <div className="mt-2 space-y-2">
              {deals.length === 0 ? (
                <p className="text-muted-foreground px-1 text-xs">
                  {tSidebar('noDeals')}
                </p>
              ) : (
                deals.map((deal) => (
                  <div key={deal.id} className="bg-muted rounded-lg px-3 py-2">
                    <p className="text-foreground text-sm font-medium">
                      {deal.title}
                    </p>
                    <div className="text-muted-foreground mt-1 flex items-center justify-between text-xs">
                      <span>
                        {deal.currency ?? '$'}
                        {deal.value.toLocaleString()}
                      </span>
                      {deal.stage && (
                        <span
                          className="rounded-full px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: `${deal.stage.color}20`,
                            color: deal.stage.color,
                          }}
                        >
                          {deal.stage.name}
                        </span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Divider */}
          <div className="border-border my-4 border-t" />

          {/* Call Preferences */}
          <div>
            <div className="text-muted-foreground flex items-center gap-2 px-1 text-xs font-medium tracking-wider uppercase">
              <Phone className="h-3 w-3" />
              Call Preferences
            </div>
            <div className="mt-2 space-y-2 rounded-lg border border-border bg-muted/40 p-2.5 text-xs">
              <label className="flex cursor-pointer items-center justify-between gap-2 text-foreground">
                <span>VIP (prefers human, jumps queue)</span>
                <input
                  type="checkbox"
                  checked={isVip}
                  disabled={savingCallPrefs}
                  onChange={async (e) => {
                    const next = e.target.checked;
                    setSavingCallPrefs(true);
                    try {
                      const r = await fetch(`/api/voice/contacts/${encodeURIComponent(contact.id)}/preferences`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ isVip: next }),
                      });
                      if (!r.ok) throw new Error('Failed to save');
                      setIsVip(next);
                      toast.success(next ? 'Marked as VIP' : 'VIP removed');
                    } catch {
                      toast.error('Could not update VIP preference');
                    } finally {
                      setSavingCallPrefs(false);
                    }
                  }}
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-2 text-foreground">
                <span>Do not call</span>
                <input
                  type="checkbox"
                  checked={doNotCall}
                  disabled={savingCallPrefs}
                  onChange={async (e) => {
                    const next = e.target.checked;
                    setSavingCallPrefs(true);
                    try {
                      const r = await fetch(`/api/voice/contacts/${encodeURIComponent(contact.id)}/preferences`, {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ doNotCall: next }),
                      });
                      if (!r.ok) throw new Error('Failed to save');
                      setDoNotCall(next);
                      toast.success(next ? 'Outbound calls blocked' : 'Outbound calls allowed');
                    } catch {
                      toast.error('Could not update Do not call');
                    } finally {
                      setSavingCallPrefs(false);
                    }
                  }}
                />
              </label>
            </div>
          </div>

          {/* Notes */}
          <div>
            <div className="text-muted-foreground flex items-center gap-2 px-1 text-xs font-medium tracking-wider uppercase">
              <StickyNote className="h-3 w-3" />
              {tSidebar('notes')}
            </div>
            <div className="mt-2">
              <div className="flex gap-2">
                <textarea
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                  placeholder={tSidebar('addNotePlaceholder')}
                  rows={2}
                  className="border-border bg-muted text-foreground placeholder-muted-foreground focus:border-primary/50 flex-1 resize-none rounded-lg border px-3 py-2 text-xs outline-none"
                />
                <Button
                  size="sm"
                  className="bg-primary hover:bg-primary-hover h-auto px-2"
                  onClick={handleAddNote}
                  disabled={!newNote.trim() || addingNote}
                >
                  <Plus className="h-3 w-3" />
                </Button>
              </div>

              <div className="mt-2 space-y-2">
                {notes.map((note) => (
                  <div key={note.id} className="bg-muted rounded-lg px-3 py-2">
                    <p className="text-muted-foreground text-xs whitespace-pre-wrap">
                      {note.note_text}
                    </p>
                    <p className="text-muted-foreground mt-1 text-[10px]">
                      {format(new Date(note.created_at), 'PP HH:mm', {
                        locale: dateLocale,
                      })}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}
