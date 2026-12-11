import { Module, forwardRef } from "@nestjs/common";
import { HandoverService } from "../services/handover.service";
import { RealtimeService } from "../services/realtime.service";
import { HandoverController } from "../controllers/handover/handover.controller";
import { HandoverSweepController } from "../controllers/internal/handover-sweep.controller";
import { HandoverGateway } from "../gateways/handover.gateway";
import { WsAuthService } from "../common/ws/ws-auth.service";
import { PrismaModule } from "./prisma.module";
import { WhatsappSendModule } from "./whatsapp/whatsapp-send.module";
import { NotificationsModule } from "./notifications.module";
import { DataExtractionModule } from "./data-extraction.module";

/**
 * Live human-handover: the authenticated Inbox controller + the service that
 * runs the state machine and triggers, plus the Realtime publisher. Exports
 * HandoverService so the public chat path (ChatModule) can run the AI-pause /
 * keyword-trigger / stall hooks on the hot path.
 */
@Module({
  imports: [
    PrismaModule,
    WhatsappSendModule,
    forwardRef(() => NotificationsModule),
    DataExtractionModule,
  ],
  controllers: [HandoverController, HandoverSweepController],
  providers: [HandoverService, RealtimeService, HandoverGateway, WsAuthService],
  exports: [HandoverService, RealtimeService],
})
export class HandoverModule {}
