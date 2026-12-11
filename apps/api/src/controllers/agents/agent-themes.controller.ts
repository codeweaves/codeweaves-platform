import {
  Controller,
  Get,
  Put,
  Patch,
  Post,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
} from "@nestjs/common";
import {
  ApiTags,
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiParam,
  ApiQuery,
} from "@nestjs/swagger";
import type { Response } from "express";
import { AgentThemesService } from "../../services/agent-themes.service";
import { ZodValidationPipe } from "../../pipes/zod-validation.pipe";
import {
  CurrentUser,
  CurrentUserData,
} from "../../decorators/current-user.decorator";
import {
  widgetThemeSchema,
  partialWidgetThemeSchema,
  expectedVersionQuerySchema,
} from "../../models/agent-theme.dto";
import type {
  WidgetTheme,
  PartialWidgetTheme,
} from "../../models/agent-theme.dto";
import { RequirePermission } from "../../decorators/require-permission.decorator";
import { Resource, Action } from "../../common/rbac/rbac.types";

@ApiTags("Agent Themes")
@ApiBearerAuth()
@Controller("agents/:id/theme")
export class AgentThemesController {
  constructor(private readonly themesService: AgentThemesService) {}

  @Get()
  @RequirePermission(Resource.AgentTheme, Action.Read)
  @ApiOperation({ summary: "Get agent theme configuration" })
  @ApiParam({ name: "id", description: "Agent UUID" })
  @ApiResponse({ status: 200, description: "Theme configuration with version" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiResponse({ status: 404, description: "Agent not found" })
  async getTheme(
    @Param("id", ParseUUIDPipe) agentId: string,
    @CurrentUser() user: CurrentUserData,
    @Res({ passthrough: true }) res: Response,
  ) {
    const theme = await this.themesService.getTheme(agentId, user);
    res.setHeader("ETag", `"${theme.version}"`);
    return theme;
  }

  @Put()
  @RequirePermission(Resource.AgentTheme, Action.Update)
  @ApiOperation({ summary: "Replace full agent theme configuration" })
  @ApiParam({ name: "id", description: "Agent UUID" })
  @ApiQuery({
    name: "expectedVersion",
    required: false,
    type: Number,
    description: "Theme version the editor loaded",
  })
  @ApiResponse({ status: 200, description: "Theme updated" })
  @ApiResponse({ status: 400, description: "Validation failed" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiResponse({ status: 404, description: "Agent not found" })
  @ApiResponse({
    status: 409,
    description: "expectedVersion is stale; nothing saved",
  })
  async updateTheme(
    @Param("id", ParseUUIDPipe) agentId: string,
    @Body(new ZodValidationPipe(widgetThemeSchema)) config: WidgetTheme,
    @CurrentUser() user: CurrentUserData,
    @Query("expectedVersion", new ZodValidationPipe(expectedVersionQuerySchema))
    expectedVersion?: number,
  ) {
    return this.themesService.updateTheme(
      agentId,
      config,
      user,
      expectedVersion,
    );
  }

  @Patch()
  @RequirePermission(Resource.AgentTheme, Action.Update)
  @ApiOperation({ summary: "Partially update agent theme configuration" })
  @ApiParam({ name: "id", description: "Agent UUID" })
  @ApiQuery({
    name: "expectedVersion",
    required: false,
    type: Number,
    description: "Theme version the editor loaded",
  })
  @ApiResponse({ status: 200, description: "Theme patched" })
  @ApiResponse({ status: 400, description: "Validation failed" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiResponse({ status: 404, description: "Agent not found" })
  @ApiResponse({
    status: 409,
    description: "expectedVersion is stale; nothing saved",
  })
  async patchTheme(
    @Param("id", ParseUUIDPipe) agentId: string,
    @Body(new ZodValidationPipe(partialWidgetThemeSchema))
    config: PartialWidgetTheme,
    @CurrentUser() user: CurrentUserData,
    @Query("expectedVersion", new ZodValidationPipe(expectedVersionQuerySchema))
    expectedVersion?: number,
  ) {
    return this.themesService.patchTheme(
      agentId,
      config,
      user,
      expectedVersion,
    );
  }

  @Post("reset")
  @RequirePermission(Resource.AgentTheme, Action.Update)
  @ApiOperation({ summary: "Reset agent theme to defaults" })
  @ApiParam({ name: "id", description: "Agent UUID" })
  @ApiQuery({
    name: "expectedVersion",
    required: false,
    type: Number,
    description: "Theme version the editor loaded",
  })
  @ApiResponse({ status: 200, description: "Theme reset to defaults" })
  @ApiResponse({ status: 401, description: "Unauthorized" })
  @ApiResponse({ status: 403, description: "Forbidden" })
  @ApiResponse({ status: 404, description: "Agent not found" })
  @ApiResponse({
    status: 409,
    description: "expectedVersion is stale; nothing saved",
  })
  async resetTheme(
    @Param("id", ParseUUIDPipe) agentId: string,
    @CurrentUser() user: CurrentUserData,
    @Query("expectedVersion", new ZodValidationPipe(expectedVersionQuerySchema))
    expectedVersion?: number,
  ) {
    return this.themesService.resetTheme(agentId, user, expectedVersion);
  }
}
