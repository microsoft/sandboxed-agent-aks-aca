# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

locals {
  # Deterministic global ACR suffix without an extra random provider.
  name_suffix = substr(sha256("${var.subscription_id}/${var.prefix}"), 0, 10)
  tags = merge(var.tags, {
    workload    = "brains-hands"
    environment = "test"
    managed_by  = "terraform"
  })
}

resource "azurerm_resource_group" "workload" {
  name     = "rg-${var.prefix}-brains-hands"
  location = var.location
  tags     = local.tags
}

resource "azurerm_container_registry" "brain" {
  name                          = "acr${var.prefix}${local.name_suffix}"
  resource_group_name           = azurerm_resource_group.workload.name
  location                      = var.location
  sku                           = "Basic"
  admin_enabled                 = false
  anonymous_pull_enabled        = false
  public_network_access_enabled = true
  tags                          = local.tags

  # Test trade-off: authenticated public ACR, encryption at rest by Azure.
  # Private endpoints require Premium plus additional DNS/network resources.
}