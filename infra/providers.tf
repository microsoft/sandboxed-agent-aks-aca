# Copyright (c) Microsoft Corporation.
# Licensed under the MIT license.

provider "azurerm" {
  subscription_id                 = var.subscription_id
  resource_provider_registrations = "none"

  features {}
}

provider "azapi" {
  subscription_id            = var.subscription_id
  skip_provider_registration = true
  enable_preflight           = false
}

# Authentication comes from the operator's environment, never Terraform secrets.
# Required resource providers (Microsoft.App, Microsoft.ContainerService,
# Microsoft.ContainerRegistry, Microsoft.ManagedIdentity, Microsoft.Network,
# Microsoft.Compute) must already be registered before any future deployment.
# No backend is provisioned here; protect state in an encrypted, access-controlled
# backend before shared use. No application secrets or kubeconfig outputs exist.