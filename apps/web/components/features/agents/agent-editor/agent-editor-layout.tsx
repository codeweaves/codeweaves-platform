"use client";

import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import {
  Save,
  RotateCcw,
  ChevronDown,
  Loader2,
  RotateCw,
  ExternalLink,
  ArrowLeft,
} from "lucide-react";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import {
  agentAiConfigUpdateSchema,
  defaultWidgetTheme,
  voiceConfigSchema,
} from "@repo/validation";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useSidebar } from "@/components/ui/sidebar";
import { usePageHeader } from "@/components/layout/page-header";
import { useGuardedNavigate } from "@/components/layout/unsaved-changes-guard";
import { ApiError, useApiClient } from "@/lib/api-client";
import { useUpdateAgent, type Agent } from "@/hooks/use-agents";
import { usePermissions } from "@/hooks/use-permissions";
import {
  useUpdateAgentTheme,
  useResetAgentTheme,
} from "@/hooks/use-agent-theme";
import { useUnsavedChangesWarning } from "@/hooks/use-unsaved-changes-warning";
import {
  agentEditorConfigQueryKey,
  type AgentEditorConfigResponse,
} from "@/hooks/use-agent-editor-config";
import { EmbedCodeDialog } from "../embed-code-dialog";
import {
  AgentEditorSidebar,
  useEditorSections,
  type CategoryId,
} from "./agent-editor-sidebar";
import { AgentEditorForm } from "./agent-editor-form";
import { hasConsentLinkError } from "./sections/consent-settings";
import { agentNameError, BUBBLE_TEXT_MAX, GREETING_MAX } from "./field-limits";
import { AgentPreview, type PreviewMessage } from "./agent-preview";
import {
  AgentEditorProvider,
  useAgentEditor,
  agentToFormData,
  toPreviewFormData,
  type AgentFormData,
  type InitialAgentKnowledge,
  type EditorDataField,
} from "./agent-editor-context";

const THEME_CONFLICT_MESSAGE =
  "Someone else changed this agent. Reload to see their changes.";

/** Server field paths that a section renders inline, and where they live. */
const FIELD_SECTIONS: Record<string, CategoryId> = {
  name: "general",
  welcomeMessage: "behavior",
  "bubble.text": "appearance",
};

// Inner component that uses context
function AgentEditorContent({
  initialThemeVersion,
}: {
  initialThemeVersion: number;
}) {
  const {
    agent,
    formData,
    savedFormData,
    themeData,
    hasThemeChanges,
    hasUnsavedChanges,
    resetToSaved,
    markSaved,
    setFieldErrors,
  } = useAgentEditor();
  const api = useApiClient();
  const queryClient = useQueryClient();
  const updateAgent = useUpdateAgent();
  const updateTheme = useUpdateAgentTheme();
  const resetTheme = useResetAgentTheme();
  const { setOpen, open } = useSidebar();
  const { setTitle, setActions } = usePageHeader();
  const navigate = useGuardedNavigate();
  const { can } = usePermissions();
  const canUpdateAgent = can("Agent:Update");
  const editorSections = useEditorSections();
  const canEditConsent = editorSections.some((s) => s.id === "consent");

  const [selectedCategory, setSelectedCategory] = useState<CategoryId>(
    () => editorSections[0]?.id ?? "general",
  );
  const [status, setStatus] = useState(agent.status);
  const [statusPending, setStatusPending] = useState(false);
  const [pendingDirection, setPendingDirection] = useState<
    "activating" | "deactivating" | null
  >(null);
  const [saving, setSaving] = useState(false);
  const [resetDefaultsOpen, setResetDefaultsOpen] = useState(false);
  const [deactivateConfirmOpen, setDeactivateConfirmOpen] = useState(false);
  // The theme version this tab last loaded or wrote; sent with every theme write.
  const themeVersionRef = useRef(initialThemeVersion);

  // Preview conversation state — holds ONLY the simulated exchange (user
  // messages + mock AI replies). The greeting is NOT stored here; it's derived
  // from `welcomeMessage` and prepended for display, so an empty welcome shows
  // no greeting bubble — matching the live widget.
  const [previewMessages, setPreviewMessages] = useState<PreviewMessage[]>([]);

  // Scrollbar visibility for form area
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollTimer = useRef<number | null>(null);
  const aiReplyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Collapse main sidebar on mount, restore on unmount.
  // `open` is intentionally captured once at mount — deps are [] so the closure is stable.
  useEffect(() => {
    const previousState = open;
    setOpen(false);
    return () => {
      setOpen(previousState);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const changeStatus = async (checked: boolean) => {
    const newStatus = checked ? "ACTIVE" : "INACTIVE";
    try {
      setStatusPending(true);
      setPendingDirection(checked ? "activating" : "deactivating");
      await updateAgent.mutateAsync({
        id: agent.id,
        data: { status: newStatus },
      });
      setStatus(newStatus as "ACTIVE" | "INACTIVE");
      toast.success(checked ? "Agent activated" : "Agent deactivated");
    } catch {
      toast.error("Failed to update status");
    } finally {
      setStatusPending(false);
      setPendingDirection(null);
    }
  };

  // Stable ref for toggle handler to avoid infinite re-render loop in setActions effect
  const toggleRef = useRef<(checked: boolean) => void>(undefined);
  toggleRef.current = (checked: boolean) => {
    // Turning off takes the widget down on every site at once, so it asks first.
    if (checked) void changeStatus(true);
    else setDeactivateConfirmOpen(true);
  };

  // Set page header title (with back button), clear on unmount
  useEffect(() => {
    setTitle(
      <div className="flex items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          onClick={() => navigate("/dashboard/agents")}
          aria-label="Back to agents"
          className="h-8 w-8 shrink-0"
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <span>{formData.name || agent.name}</span>
      </div>,
    );
    return () => {
      setTitle("");
    };
  }, [formData.name, agent.name, setTitle, navigate]);

  // Set page header actions (toggle + embed), update when status changes
  useEffect(() => {
    const cleanup = () => setActions(null);
    setActions(
      <div className="flex items-center gap-4">
        <div className="flex items-center gap-2">
          {statusPending ? (
            <span className="text-sm text-muted-foreground">
              {pendingDirection === "activating"
                ? "Activating..."
                : "Deactivating..."}
            </span>
          ) : (
            <>
              <Switch
                checked={status === "ACTIVE"}
                onCheckedChange={(checked) => toggleRef.current?.(checked)}
                disabled={!canUpdateAgent}
                aria-label="Toggle agent status"
              />
              <Badge variant={status === "ACTIVE" ? "default" : "secondary"}>
                {status === "ACTIVE" ? "Active" : "Inactive"}
              </Badge>
            </>
          )}
        </div>
        <Button
          variant="outline"
          size="sm"
          onClick={() => window.open(`/agents/demo/${agent.id}`, "_blank")}
          aria-label="Open demo"
        >
          <ExternalLink className="h-4 w-4" />
          Demo
        </Button>
        <EmbedCodeDialog
          publicId={agent.publicId}
          allowedDomains={agent.allowedDomains}
        />
      </div>,
    );
    return cleanup;
  }, [
    status,
    statusPending,
    pendingDirection,
    canUpdateAgent,
    agent.publicId,
    agent.id,
    agent.allowedDomains,
    setActions,
  ]);

  // Warn about unsaved changes on tab close/refresh and client-side navigation
  useUnsavedChangesWarning(hasUnsavedChanges);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => {
      if (scrollTimer.current) window.clearTimeout(scrollTimer.current);
      if (aiReplyTimer.current) clearTimeout(aiReplyTimer.current);
    };
  }, []);

  const showFirstError = useCallback(
    (sections: Set<CategoryId>) => {
      const first =
        editorSections.find((s) => sections.has(s.id))?.id ?? [...sections][0];
      if (first) setSelectedCategory(first);
      // After the section renders, so a Save that seems to do nothing at least
      // lands the user on the invalid field.
      requestAnimationFrame(() => {
        const field = scrollRef.current?.querySelector<HTMLElement>(
          '[aria-invalid="true"]',
        );
        field?.scrollIntoView({ block: "center" });
        field?.focus({ preventScroll: true });
      });
    },
    [editorSections],
  );

  const reloadEditor = useCallback(() => {
    // Clearing the cached bundle shows the loader and remounts the editor with
    // the fresh server state, so nothing from this tab's edits lingers.
    void queryClient.resetQueries({
      queryKey: agentEditorConfigQueryKey(agent.id),
    });
  }, [queryClient, agent.id]);

  const showConflict = useCallback(() => {
    toast.error(THEME_CONFLICT_MESSAGE, {
      duration: Infinity,
      action: { label: "Reload", onClick: reloadEditor },
    });
  }, [reloadEditor]);

  // Ref for retry — always calls the latest handleSave without stale closure
  const handleSaveRef = useRef<() => void>(undefined);

  const handleSave = useCallback(async () => {
    setSaving(true);
    try {
      // Client-side validation collects every error, shows each inline at its
      // field, then jumps to the first section (in nav order) that has one and
      // focuses the field. It never toasts: toasts are reserved for API errors.
      const sectionsWithErrors = new Set<CategoryId>();
      const errors: Record<string, string> = {};
      const addError = (
        section: CategoryId,
        key?: string,
        message?: string,
      ) => {
        sectionsWithErrors.add(section);
        if (key && message) errors[key] = message;
      };

      // Voice config: every control is a constrained Select/Switch, so this
      // can't realistically fail from the UI. Kept so a bad config never
      // reaches the server as a 400.
      if (
        formData.voiceEnabled &&
        formData.voiceConfig &&
        !voiceConfigSchema.safeParse(formData.voiceConfig).success
      ) {
        addError("voice");
      }

      // The Integration section renders its own inline range errors.
      if (!agentAiConfigUpdateSchema.safeParse(formData.aiConfig).success) {
        addError("integration");
      }

      // The Privacy Notice section already shows the error under the link.
      if (canEditConsent && hasConsentLinkError(themeData.consent)) {
        addError("consent");
      }

      // Only fields that will be sent are checked, so a stored value that
      // predates a limit never blocks an unrelated save.
      if (formData.name !== savedFormData.name) {
        const nameError = agentNameError(formData.name);
        if (nameError) addError("general", "name", nameError);
      }
      if (
        formData.welcomeMessage !== savedFormData.welcomeMessage &&
        formData.welcomeMessage.length > GREETING_MAX
      ) {
        addError(
          "behavior",
          "welcomeMessage",
          `Greeting message must be ${GREETING_MAX} characters or fewer`,
        );
      }
      if (hasThemeChanges && themeData.bubble.text.length > BUBBLE_TEXT_MAX) {
        addError(
          "appearance",
          "bubble.text",
          `Bubble text must be ${BUBBLE_TEXT_MAX} characters or fewer`,
        );
      }

      // Empty conversation starters / fallback phrases are rejected by the
      // server schemas (`min(1)`).
      themeData.starters.forEach((starter, index) => {
        if (starter.message.trim().length === 0) {
          addError(
            "behavior",
            `starters.${index}`,
            "Conversation starter can't be empty. Add text or remove it.",
          );
        }
      });
      formData.fallbackPhrases.forEach((phrase, index) => {
        if (phrase.trim().length === 0) {
          addError(
            "behavior",
            `fallbackPhrases.${index}`,
            "Fallback phrase can't be empty. Add text or remove it.",
          );
        }
      });

      // Data-capture fields: server rejects empty labels, malformed keys, and
      // duplicate keys (updateDataFieldsSchema).
      const seenKeys = new Set<string>();
      formData.dataFields.forEach((field, index) => {
        if (field.label.trim().length === 0) {
          addError(
            "dataCapture",
            `dataFields.${index}.label`,
            "Field label can't be empty. Add a label or remove the field.",
          );
        }
        if (!/^[a-z][a-z0-9_]*$/.test(field.key)) {
          addError(
            "dataCapture",
            `dataFields.${index}.key`,
            "Key must start with a lowercase letter and use only lowercase letters, digits, and underscores.",
          );
        } else if (seenKeys.has(field.key)) {
          addError(
            "dataCapture",
            `dataFields.${index}.key`,
            `Duplicate key "${field.key}". Each field needs a unique key.`,
          );
        }
        seenKeys.add(field.key);
      });

      if (sectionsWithErrors.size > 0) {
        setFieldErrors(errors);
        showFirstError(sectionsWithErrors);
        setSaving(false);
        return;
      }

      /**
       * Send ONLY the fields that actually changed.
       *
       * This used to send all of them on every save, which broke the moment the
       * editor's sections became separately grantable roles: the payload always
       * contained `systemPrompt` and the handover flags, so someone holding only
       * `org.agent_editor` got a 403 for touching a colour. The server checks
       * permissions per field, so an untouched section must not appear at all.
       *
       * It is also just better: no clobbering a field a teammate changed while
       * this editor was open.
       */
      const payload: Record<string, unknown> = {};
      const putIfChanged = (
        key: string,
        current: unknown,
        saved: unknown,
        value: unknown = current,
      ) => {
        // JSON compare so arrays and the config blobs work the same as scalars.
        if (JSON.stringify(current) !== JSON.stringify(saved))
          payload[key] = value;
      };

      putIfChanged("name", formData.name, savedFormData.name);
      putIfChanged(
        "systemPrompt",
        formData.systemPrompt,
        savedFormData.systemPrompt,
        formData.systemPrompt || null,
      );
      putIfChanged(
        "welcomeMessage",
        formData.welcomeMessage,
        savedFormData.welcomeMessage,
        formData.welcomeMessage || null,
      );
      putIfChanged(
        "allowedDomains",
        formData.allowedDomains,
        savedFormData.allowedDomains,
      );
      putIfChanged(
        "voiceEnabled",
        formData.voiceEnabled,
        savedFormData.voiceEnabled,
      );
      putIfChanged(
        "voiceConfig",
        formData.voiceConfig,
        savedFormData.voiceConfig,
      );
      // Whole aiConfig blob. Backend's `agentAiConfigUpdateSchema` is partial, so
      // sending the full object is safe — each field is validated independently.
      putIfChanged("aiConfig", formData.aiConfig, savedFormData.aiConfig);
      putIfChanged(
        "categoryKeywords",
        formData.categoryKeywords,
        savedFormData.categoryKeywords,
      );
      putIfChanged(
        "supportedLanguages",
        formData.supportedLanguages,
        savedFormData.supportedLanguages,
      );
      putIfChanged(
        "sessionLifetimeHours",
        formData.sessionLifetimeHours,
        savedFormData.sessionLifetimeHours,
      );
      putIfChanged(
        "fallbackPhrases",
        formData.fallbackPhrases,
        savedFormData.fallbackPhrases,
      );
      putIfChanged(
        "humanTakeoverEnabled",
        formData.humanTakeoverEnabled,
        savedFormData.humanTakeoverEnabled,
      );
      putIfChanged(
        "showTalkToHumanButton",
        formData.showTalkToHumanButton,
        savedFormData.showTalkToHumanButton,
      );
      putIfChanged(
        "humanConnectedLabel",
        formData.humanConnectedLabel,
        savedFormData.humanConnectedLabel,
        formData.humanConnectedLabel.trim() || null,
      );
      putIfChanged(
        "handoverEmailEnabled",
        formData.handoverEmailEnabled,
        savedFormData.handoverEmailEnabled,
      );
      putIfChanged(
        "handoverEmailRecipients",
        formData.handoverEmailRecipients,
        savedFormData.handoverEmailRecipients,
      );
      putIfChanged(
        "capturePageUrl",
        formData.capturePageUrl,
        savedFormData.capturePageUrl,
      );

      // Save agent config and theme in parallel. Skip the agent PATCH
      // entirely when only a sub-resource (theme, knowledge, fields) changed.
      const promises: Promise<unknown>[] = [];
      if (Object.keys(payload).length > 0) {
        promises.push(updateAgent.mutateAsync({ id: agent.id, data: payload }));
      }

      if (hasThemeChanges) {
        promises.push(
          updateTheme
            .mutateAsync({
              agentId: agent.id,
              config: themeData,
              expectedVersion: themeVersionRef.current,
            })
            .then((saved) => {
              themeVersionRef.current = saved.version;
            }),
        );
      }

      // Knowledge Base has its own endpoint (PUT for upsert, DELETE for removal)
      // but behaviours are merged into this single Save flow so users don't
      // have to click two different save buttons. State transitions:
      //   prior → now       action
      //   ''    → ''        skip
      //   ''    → 'text'    PUT (create)
      //   'old' → 'new'     PUT (update)
      //   'old' → ''        DELETE (remove)
      const kbChanged =
        formData.knowledgeContent !== savedFormData.knowledgeContent;
      if (kbChanged) {
        const newContent = formData.knowledgeContent.trim();
        const oldContent = savedFormData.knowledgeContent.trim();
        if (newContent) {
          promises.push(
            api.put(`/agents/${agent.id}/knowledge`, {
              content: formData.knowledgeContent,
              sourceFileName: formData.knowledgeSourceFileName,
              sourceMimeType: formData.knowledgeSourceMimeType,
            }),
          );
        } else if (oldContent) {
          promises.push(api.delete(`/agents/${agent.id}/knowledge`));
        }
      }

      // Data-capture fields: replace-all PUT (the editor sends the whole list).
      // Only fire when changed — compared by serialised value (small list,
      // order-sensitive).
      const dataFieldsChanged =
        JSON.stringify(formData.dataFields) !==
        JSON.stringify(savedFormData.dataFields);
      if (dataFieldsChanged) {
        promises.push(
          api.put(`/agents/${agent.id}/data-fields`, {
            fields: formData.dataFields,
          }),
        );
      }

      await Promise.all(promises);

      // Optimistic-on-success cache update: write the known-new state into
      // the editor-config query so the next render shows updated data WITHOUT
      // triggering a refetch. The backend confirmed all pieces persisted; we
      // already have the canonical values in formData/themeData locally.
      //
      // Hard page reload bypasses this and hits the real GET, which is the
      // correct behaviour — no staleness windows beyond the tab's lifetime.
      queryClient.setQueryData<AgentEditorConfigResponse>(
        agentEditorConfigQueryKey(agent.id),
        (old) => {
          // Build an updated bundle. If there's no cached value (rare — only
          // happens if the query was evicted mid-save), fall back to a
          // synthesised bundle using the current agent + form state.
          const baseAgent = old?.agent ?? agent;
          const updatedAgent: Agent = {
            ...baseAgent,
            name: formData.name,
            systemPrompt: formData.systemPrompt || null,
            welcomeMessage: formData.welcomeMessage || null,
            allowedDomains: formData.allowedDomains,
            voiceEnabled: formData.voiceEnabled,
            voiceConfig: formData.voiceConfig,
            aiConfig: formData.aiConfig,
            fallbackPhrases: formData.fallbackPhrases,
            humanTakeoverEnabled: formData.humanTakeoverEnabled,
            showTalkToHumanButton: formData.showTalkToHumanButton,
            humanConnectedLabel: formData.humanConnectedLabel.trim() || null,
            handoverEmailEnabled: formData.handoverEmailEnabled,
            handoverEmailRecipients: formData.handoverEmailRecipients,
            capturePageUrl: formData.capturePageUrl,
          };

          const newKnowledge = formData.knowledgeContent.trim()
            ? {
                id: old?.knowledge?.id ?? "",
                content: formData.knowledgeContent,
                sourceFileName: formData.knowledgeSourceFileName,
                sourceMimeType: formData.knowledgeSourceMimeType,
                contentTokens: old?.knowledge?.contentTokens ?? null,
                sourceSizeBytes: old?.knowledge?.sourceSizeBytes ?? null,
                createdAt:
                  old?.knowledge?.createdAt ?? new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              }
            : null;

          return {
            agent: updatedAgent,
            // Theme envelope: `{ config, version }`, with the version the
            // server returned so a remount sends the right expectedVersion.
            theme: hasThemeChanges
              ? { config: themeData, version: themeVersionRef.current }
              : (old?.theme ?? {
                  config: themeData,
                  version: themeVersionRef.current,
                }),
            knowledge: newKnowledge,
            // Synthesise rows from form state (id/timestamps are placeholders
            // until the next hard reload hits the real GET).
            dataFields: formData.dataFields.map((f, index) => ({
              ...f,
              id: "",
              order: index,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            })),
          };
        },
      );

      markSaved(formData, themeData);
      toast.success("Changes saved successfully");
    } catch (err) {
      // The unsaved edits stay on screen until the user chooses to reload.
      if (err instanceof ApiError && err.status === 409) {
        showConflict();
        return;
      }

      const serverFieldErrors = err instanceof ApiError ? err.fieldErrors : [];
      const inlineErrors: Record<string, string> = {};
      const inlineSections = new Set<CategoryId>();
      for (const { field, message } of serverFieldErrors) {
        const section = FIELD_SECTIONS[field];
        if (section) {
          inlineErrors[field] = message;
          inlineSections.add(section);
        }
      }
      if (inlineSections.size > 0) {
        setFieldErrors(inlineErrors);
        showFirstError(inlineSections);
        return;
      }

      toast.error("Failed to save changes", {
        // The API's reason, e.g. an uploaded image that must be uploaded again,
        // or the field message of a 400 instead of "Validation failed".
        description:
          serverFieldErrors[0]?.message ??
          (err instanceof Error ? err.message : undefined),
        action: {
          label: "Retry",
          onClick: () => handleSaveRef.current?.(),
        },
      });
    } finally {
      setSaving(false);
    }
  }, [
    agent,
    formData,
    savedFormData,
    hasThemeChanges,
    themeData,
    canEditConsent,
    api,
    updateAgent,
    updateTheme,
    markSaved,
    queryClient,
    setFieldErrors,
    showFirstError,
    showConflict,
  ]);

  handleSaveRef.current = handleSave;

  const handleResetToDefaults = async () => {
    setResetDefaultsOpen(false);
    setSaving(true);
    try {
      const result = await resetTheme.mutateAsync({
        agentId: agent.id,
        expectedVersion: themeVersionRef.current,
      });
      themeVersionRef.current = result.version;
      const newTheme = result.config ?? defaultWidgetTheme;
      queryClient.setQueryData<AgentEditorConfigResponse>(
        agentEditorConfigQueryKey(agent.id),
        (old) =>
          old && {
            ...old,
            theme: { config: newTheme, version: result.version },
          },
      );
      markSaved(formData, newTheme);
      toast.success("Theme reset to defaults");
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) showConflict();
      else toast.error("Failed to reset theme to defaults");
    } finally {
      setSaving(false);
    }
  };

  const handleSendPreviewMessage = (message: string) => {
    const userMessage: PreviewMessage = {
      type: "user",
      text: message,
      timestamp: new Date(),
    };
    setPreviewMessages((prev) => [...prev, userMessage]);

    // Simulate AI response
    aiReplyTimer.current = setTimeout(() => {
      const aiResponse: PreviewMessage = {
        type: "system",
        text: "Thanks for your message! This is a preview response from your chat agent.",
        timestamp: new Date(),
      };
      setPreviewMessages((prev) => [...prev, aiResponse]);
    }, 1000);
  };

  const handleScrollBarVisibility = () => {
    const el = scrollRef.current;
    if (!el) return;
    el.classList.add("scrolling");
    if (scrollTimer.current) window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => {
      el.classList.remove("scrolling");
    }, 700);
  };

  const handleReset = () => {
    resetToSaved();
    setPreviewMessages([]);
  };

  // Build preview form data from agent form + theme data
  const previewFormData = useMemo(
    () => toPreviewFormData(formData, themeData),
    [formData, themeData],
  );

  // Stable timestamp for the derived greeting bubble (cosmetic; kept constant
  // so it doesn't jump every time the conversation changes).
  const greetingTimestamp = useMemo(() => new Date(), []);

  // Prepend the greeting only when a welcome message is configured, mirroring
  // the live widget (no greeting bubble when `welcomeMessage` is empty).
  const displayPreviewMessages = useMemo<PreviewMessage[]>(() => {
    const greeting = formData.welcomeMessage?.trim();
    if (!greeting) return previewMessages;
    return [
      { type: "system", text: greeting, timestamp: greetingTimestamp },
      ...previewMessages,
    ];
  }, [formData.welcomeMessage, previewMessages, greetingTimestamp]);

  return (
    // Negative margins cancel the dashboard shell's content padding (px-8 py-7)
    // so the editor goes full-bleed within the centered content column.
    <div className="-mx-8 -my-7 flex h-[calc(100vh-4rem)] overflow-hidden bg-background">
      {/* Content area: Sidebar + Form + Preview */}
      {/* Config Sidebar */}
      <AgentEditorSidebar
        selectedCategory={selectedCategory}
        onCategoryChange={setSelectedCategory}
      />

      {/* Form area */}
      <div className="flex min-h-0 min-w-0 flex-3 flex-col">
        <div
          // `overflow-y` is deliberately managed in globals.css (.scrollarea)
          // so `@supports (overflow: overlay)` can upgrade to an overlay
          // scrollbar on WebKit/Blink. Don't re-apply `overflow-y-auto` here
          // — Tailwind's utility would win specificity and kill the overlay.
          className="scrollarea flex-1 bg-card p-6 pb-20"
          ref={scrollRef}
          onScroll={handleScrollBarVisibility}
        >
          <AgentEditorForm selectedCategory={selectedCategory} />
        </div>

        {/* Sticky bottom action bar */}
        <div className="border-t border-border bg-card px-6 py-4 shadow-lg">
          <div className="flex justify-end gap-3">
            {/* Reset button with dropdown for "Reset to Defaults" */}
            <DropdownMenu>
              <div className="flex">
                <Button
                  variant="outline"
                  onClick={handleReset}
                  disabled={!hasUnsavedChanges || saving}
                  className="rounded-r-none border-r-0"
                >
                  <RotateCcw className="h-4 w-4" />
                  Reset
                </Button>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    size="icon"
                    className="rounded-l-none"
                    disabled={saving}
                    aria-label="More reset options"
                  >
                    <ChevronDown className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
              </div>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={handleReset}
                  disabled={!hasUnsavedChanges}
                >
                  <RotateCcw className="h-4 w-4" />
                  Reset to Last Saved
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setResetDefaultsOpen(true)}>
                  <RotateCw className="h-4 w-4" />
                  Reset to Defaults
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            {/* Save button with loading state */}
            <Button
              onClick={handleSave}
              disabled={!hasUnsavedChanges || saving}
            >
              {saving ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              {saving ? "Saving..." : "Save Changes"}
            </Button>
          </div>
        </div>
      </div>

      {/* Live Preview panel */}
      <div className="flex h-full min-h-0 min-w-112.5 max-w-150 flex-2 flex-col border-l border-border bg-card">
        <AgentPreview
          formData={previewFormData}
          messages={displayPreviewMessages}
          onSendMessage={handleSendPreviewMessage}
        />
      </div>

      {/* Reset to Defaults confirmation dialog */}
      <AlertDialog open={resetDefaultsOpen} onOpenChange={setResetDefaultsOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Reset theme to defaults?</AlertDialogTitle>
            <AlertDialogDescription>
              This will reset all theme settings to their default values. This
              action cannot be undone and your current theme customizations will
              be lost.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleResetToDefaults}>
              Reset to Defaults
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={deactivateConfirmOpen}
        onOpenChange={setDeactivateConfirmOpen}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Turn this agent off?</AlertDialogTitle>
            <AlertDialogDescription>
              The chat widget will stop working on every website that uses this
              agent. Visitors already chatting will not get replies.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => void changeStatus(false)}>
              Turn off
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// Outer component that sets up the provider
interface AgentEditorLayoutProps {
  agent: Agent;
  initialThemeData?: import("@repo/validation").WidgetTheme;
  /** Stored theme version (0 when no theme row exists yet). */
  initialThemeVersion: number;
  /**
   * Stored AgentKnowledge (if any) fetched alongside the agent. `null` means
   * no record yet — the knowledge section shows an empty textarea.
   */
  initialKnowledge?: InitialAgentKnowledge | null;
  /**
   * Stored data-capture field definitions (ordered). Empty when the agent
   * collects nothing.
   */
  initialDataFields?: EditorDataField[];
}

export function AgentEditorLayout({
  agent,
  initialThemeData,
  initialThemeVersion,
  initialKnowledge,
  initialDataFields,
}: AgentEditorLayoutProps) {
  const initialFormData: AgentFormData = agentToFormData(
    agent,
    initialKnowledge ?? null,
    initialDataFields ?? [],
  );

  return (
    <AgentEditorProvider
      agent={agent}
      initialFormData={initialFormData}
      initialThemeData={initialThemeData}
    >
      <AgentEditorContent initialThemeVersion={initialThemeVersion} />
    </AgentEditorProvider>
  );
}
