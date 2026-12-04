# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

# Microsoft Foundry account and model deployment for the brain.
# Set create_foundry = false to use an existing account via openai_resource_id,
# openai_endpoint and openai_deployment instead.

locals {
  foundry_name = "foundry-${var.prefix}-${local.name_suffix}"

  # Effective model settings, whether Terraform created the account or it already existed.
  openai_resource_id = var.create_foundry ? azurerm_cognitive_account.foundry[0].id : var.openai_resource_id
  openai_endpoint    = var.create_foundry ? "https://${azurerm_cognitive_account.foundry[0].custom_subdomain_name}.services.ai.azure.com/openai" : trimsuffix(var.openai_endpoint, "/")
  openai_deployment  = var.create_foundry ? azurerm_cognitive_deployment.model[0].name : var.openai_deployment
}

resource "azurerm_cognitive_account" "foundry" {
  count                         = var.create_foundry ? 1 : 0
  name                          = local.foundry_name
  location                      = var.foundry_location
  resource_group_name           = azurerm_resource_group.workload.name
  kind                          = "AIServices"
  sku_name                      = "S0"
  custom_subdomain_name         = local.foundry_name
  project_management_enabled    = true
  local_auth_enabled            = false # Entra ID only: the brain authenticates with its workload identity, no API keys.
  public_network_access_enabled = true
  tags                          = local.tags

  identity {
    type = "SystemAssigned"
  }
}

resource "azurerm_cognitive_deployment" "model" {
  count                  = var.create_foundry ? 1 : 0
  name                   = var.foundry_deployment_name
  cognitive_account_id   = azurerm_cognitive_account.foundry[0].id
  rai_policy_name        = "Microsoft.DefaultV2"
  version_upgrade_option = "OnceNewDefaultVersionAvailable"

  model {
    format  = "OpenAI"
    name    = var.foundry_model_name
    version = var.foundry_model_version
  }

  sku {
    name     = "GlobalStandard"
    capacity = var.foundry_capacity
  }
}
