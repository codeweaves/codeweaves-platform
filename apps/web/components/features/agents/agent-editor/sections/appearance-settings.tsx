"use client";

import { useState } from "react";
import {
  CornerDownLeft,
  CornerDownRight,
  Palette,
  MessageCircle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { useAgentEditor } from "../agent-editor-context";
import { BUBBLE_TEXT_MAX } from "../field-limits";
import { FormSection } from "../form-section";
import { ColorPicker } from "../color-picker";
import { TabGroup } from "../tab-group";
import { NumberField } from "../number-field";
import { ImageUpload } from "../image-upload";

const appearanceTabs = [
  { id: "icon", label: "Chat Icon", icon: <Palette className="w-4 h-4" /> },
  {
    id: "bubble",
    label: "Bubble Prompt",
    icon: <MessageCircle className="w-4 h-4" />,
  },
];

export function AppearanceSettings() {
  const { agent, themeData, updateThemeData, fieldErrors, clearFieldError } =
    useAgentEditor();
  const bubbleError = fieldErrors["bubble.text"];
  const [activeTab, setActiveTab] = useState(bubbleError ? "bubble" : "icon");

  // A save attempt that finds a bubble error must show the Bubble Prompt tab.
  const [seenErrors, setSeenErrors] = useState(fieldErrors);
  if (seenErrors !== fieldErrors) {
    setSeenErrors(fieldErrors);
    if (bubbleError) setActiveTab("bubble");
  }

  const renderIconSettings = () => (
    <div className="space-y-6">
      <div className="space-y-3">
        <Label className="text-sm font-medium text-foreground">
          Custom Icon Image
        </Label>
        <ImageUpload
          value={themeData.icon.customImageUrl}
          onUpload={(url) => updateThemeData("icon.customImageUrl", url)}
          onRemove={() => updateThemeData("icon.customImageUrl", undefined)}
          agentId={agent.id}
          purpose="icon-image"
          previewShape="circle"
          hint="Optional · 64x64px or larger · replaces the default chat bubble icon"
        />
      </div>

      <ColorPicker
        label="Icon Background Color"
        value={themeData.icon.backgroundColor}
        onChange={(color) => updateThemeData("icon.backgroundColor", color)}
        id="iconBg"
      />

      <NumberField
        label="Icon Border Radius"
        value={themeData.icon.borderRadius}
        onChange={(val) => updateThemeData("icon.borderRadius", val)}
        min={0}
        max={50}
        unit="px"
      />

      <div className="space-y-3">
        <Label className="text-sm font-medium text-foreground">
          Icon Position
        </Label>
        <div className="flex gap-3">
          <Button
            variant={themeData.icon.position === "left" ? "default" : "outline"}
            onClick={() => updateThemeData("icon.position", "left")}
            className="flex-1 flex items-center justify-center gap-2 h-12"
          >
            <CornerDownLeft className="w-4 h-4" />
            Bottom Left
          </Button>
          <Button
            variant={
              themeData.icon.position === "right" ? "default" : "outline"
            }
            onClick={() => updateThemeData("icon.position", "right")}
            className="flex-1 flex items-center justify-center gap-2 h-12"
          >
            <CornerDownRight className="w-4 h-4" />
            Bottom Right
          </Button>
        </div>
      </div>
    </div>
  );

  const renderBubbleSettings = () => (
    <div className="space-y-6">
      <div className="grid grid-cols-3 gap-4 items-start">
        <Label
          htmlFor="bubbleText"
          className="pt-2 text-sm font-medium text-foreground"
        >
          Bubble Text
        </Label>
        <div className="col-span-2 space-y-1">
          <Input
            id="bubbleText"
            value={themeData.bubble.text}
            onChange={(e) => {
              clearFieldError("bubble.text");
              updateThemeData("bubble.text", e.target.value);
            }}
            placeholder="Need help?"
            aria-invalid={bubbleError ? true : undefined}
            aria-describedby={bubbleError ? "bubbleText-error" : undefined}
            className={cn(
              "rounded-md focus:ring-2 focus:ring-ring",
              bubbleError &&
                "border-destructive focus-visible:ring-destructive/30",
            )}
          />
          <div className="flex items-center justify-between gap-2">
            {bubbleError ? (
              <p id="bubbleText-error" className="text-xs text-destructive">
                {bubbleError}
              </p>
            ) : (
              <span />
            )}
            <p className="text-xs text-muted-foreground tabular-nums">
              {themeData.bubble.text.length}/{BUBBLE_TEXT_MAX}
            </p>
          </div>
        </div>
      </div>

      <ColorPicker
        label="Bubble Background Color"
        value={themeData.bubble.backgroundColor}
        onChange={(color) => updateThemeData("bubble.backgroundColor", color)}
        id="bubbleBg"
      />

      <ColorPicker
        label="Bubble Text Color"
        value={themeData.bubble.textColor}
        contrastAgainst={themeData.bubble.backgroundColor}
        onChange={(color) => updateThemeData("bubble.textColor", color)}
        id="bubbleTextColor"
      />

      <NumberField
        label="Show Delay"
        value={Math.round(themeData.bubble.delayMs / 1000)}
        onChange={(val) => updateThemeData("bubble.delayMs", val * 1000)}
        min={0}
        max={30}
        unit="s"
      />

      <div className="flex items-center justify-between p-4 bg-muted/50 rounded-lg">
        <div>
          <Label
            htmlFor="bubbleEnabled"
            className="text-sm font-medium text-foreground"
          >
            Enable Bubble
          </Label>
          <p className="text-xs text-muted-foreground mt-1">
            Show a prompt bubble near the chat icon
          </p>
        </div>
        <Switch
          id="bubbleEnabled"
          checked={themeData.bubble.enabled}
          onCheckedChange={(checked) =>
            updateThemeData("bubble.enabled", checked)
          }
        />
      </div>
    </div>
  );

  return (
    <div className="space-y-6">
      <FormSection
        title="Visual Appearance"
        description="Customize how your chat widget looks to visitors"
      >
        <TabGroup
          tabs={appearanceTabs}
          value={activeTab}
          onChange={setActiveTab}
          aria-label="Appearance section"
        />

        {activeTab === "icon" && renderIconSettings()}
        {activeTab === "bubble" && renderBubbleSettings()}
      </FormSection>
    </div>
  );
}
