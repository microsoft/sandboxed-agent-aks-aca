# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

resource "azapi_resource" "hands" {
  type      = "Microsoft.App/sandboxGroups@2026-07-01"
  name      = "sg-${var.prefix}-hands"
  parent_id = azurerm_resource_group.workload.id
  location  = var.sandbox_region
  tags      = local.tags

  # AzAPI 2.13.0's bundled schema omits sandboxGroups. The body below is
  # checked against the official Microsoft.App/2026-07-01 ARM reference:
  # https://learn.microsoft.com/azure/templates/microsoft.app/2026-07-01/sandboxgroups
  # Only embedded validation is bypassed; Azure still validates any future PUT.
  schema_validation_enabled = false

  body = {
    properties = {}
  }

  # No sandbox identity, ACA environment association, or sandbox VNet.
  # The 2026-07-01 ARM group schema has no outbound-policy property: the brain
  # MUST set deny-all outbound on each sandbox's DATA-PLANE create request.
  # A group alone does not enforce that policy. Never run untrusted code in
  # the brain container; transfer inputs/results through the sandbox API.
  timeouts {
    create = "30m"
    update = "30m"
    delete = "30m"
  }
}

resource "azurerm_role_assignment" "brain_sandbox_owner" {
  scope                            = azapi_resource.hands.id
  role_definition_id               = "/subscriptions/${var.subscription_id}/providers/Microsoft.Authorization/roleDefinitions/c24cf47c-5077-412d-a19c-45202126392c"
  principal_id                     = azurerm_user_assigned_identity.brain.principal_id
  principal_type                   = "ServicePrincipal"
  skip_service_principal_aad_check = true

  # Container Apps SandboxGroup Data Owner; scoped only to this group.
  # RBAC/federation propagation may require bounded retries in the application.
}