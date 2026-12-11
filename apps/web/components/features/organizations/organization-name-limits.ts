import { createOrganizationSchema } from "@repo/validation";

export const ORG_NAME_MIN = createOrganizationSchema.shape.name.minLength!;
export const ORG_NAME_MAX = createOrganizationSchema.shape.name.maxLength!;
