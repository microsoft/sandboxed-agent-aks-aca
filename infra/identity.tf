# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

resource "azurerm_user_assigned_identity" "brain" {
  name                = "id-${var.prefix}-brain"
  location            = var.location
  resource_group_name = azurerm_resource_group.workload.name
  tags                = local.tags
}

resource "azurerm_federated_identity_credential" "brain" {
  name                      = "brain-aks"
  user_assigned_identity_id = azurerm_user_assigned_identity.brain.id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = azurerm_kubernetes_cluster.brain.oidc_issuer_url
  subject                   = "system:serviceaccount:brains-hands:brain"
}

resource "azurerm_role_assignment" "brain_openai_user" {
  # The brain calls the Foundry model deployment with this identity (no API key).
  # count must not depend on a computed value, hence the inputs rather than local.openai_resource_id.
  count                            = var.create_foundry || var.openai_resource_id != "" ? 1 : 0
  scope                            = local.openai_resource_id
  role_definition_name             = "Cognitive Services OpenAI User"
  principal_id                     = azurerm_user_assigned_identity.brain.principal_id
  principal_type                   = "ServicePrincipal"
  skip_service_principal_aad_check = true
}

# Initial-test trust boundary: the brain and trusted GitHub publisher run in
# the same normal container and share this one application identity. The app
# must annotate service account brains-hands/brain with the output client ID
# and label the pod azure.workload.identity/use=true. Terraform deploys no pods.
# The brain gets the Foundry role on the account created in foundry.tf (or on
# openai_resource_id when create_foundry is false).
# A GitHub token is separately provisioned/mounted only into the trusted brain;
# never put it in variables, state, outputs, sandbox env, or sandbox files.
# Sandbox execution receives neither this UAMI nor a GitHub publishing token.