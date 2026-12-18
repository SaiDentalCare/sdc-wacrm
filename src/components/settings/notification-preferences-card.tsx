"use client";

import { useState } from "react";
import { Volume2 } from "lucide-react";
import { toast } from "sonner";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { useAuth } from "@/hooks/use-auth";
import { useNotificationSoundPref } from "@/hooks/use-browser-notifications";
import { playTestChime } from "@/lib/notifications/chime";
import { soundPrefKey, writeSoundPref } from "@/lib/notifications/notification-sound";

/**
 * KareOps Connect: "Notification preferences" in Settings → Inbox. The
 * sound preference belongs to this user in this workspace, is stored in
 * this browser only, and applies at once in every open tab.
 */
export function NotificationPreferencesCard({ className }: { className?: string }) {
  const t = useTranslations("Settings.inbox.notifications");
  const { user, accountId } = useAuth();
  const key = soundPrefKey(user?.id, accountId);
  const enabled = useNotificationSoundPref();
  const [testing, setTesting] = useState(false);

  const playTest = async () => {
    setTesting(true);
    try {
      if (!(await playTestChime())) toast.error(t("soundUnavailable"));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Card className={className}>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-foreground">
          <Volume2 className="size-4 text-primary" aria-hidden />
          {t("title")}
        </CardTitle>
        <CardDescription className="text-muted-foreground">{t("description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-4 rounded-md border border-border p-3">
          <div className="min-w-0">
            <p id="notification-sound-label" className="text-sm font-medium text-foreground">
              {t("soundLabel")}
            </p>
            <p id="notification-sound-desc" className="text-xs text-muted-foreground">
              {t("soundDesc")}
            </p>
          </div>
          <Switch
            checked={enabled}
            onCheckedChange={(next) => writeSoundPref(key, next)}
            disabled={!key}
            aria-labelledby="notification-sound-label"
            aria-describedby="notification-sound-desc"
          />
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void playTest()} disabled={testing}>
          <Volume2 className="size-4" aria-hidden />
          {t("playTest")}
        </Button>
      </CardContent>
    </Card>
  );
}
