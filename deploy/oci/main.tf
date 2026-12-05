# Observer Agent on a small VM in your own Oracle Cloud network.
#
# It checks the services it can reach from the subnet you choose and only
# dials out to Observer: the security list it creates allows no inbound
# traffic. Deploy it from the Deploy to Oracle Cloud button (Resource
# Manager), or with Terraform:
#   terraform apply -var compartment_ocid=... -var region=... -var agent_key=...

terraform {
  required_version = ">= 1.3"
  required_providers {
    oci = {
      source  = "oracle/oci"
      version = ">= 5.0.0"
    }
  }
}

provider "oci" {
  region = var.region
}

locals {
  name           = "observer-agent"
  create_network = var.subnet_id == ""
  subnet_id      = local.create_network ? oci_core_subnet.agent[0].id : var.subnet_id
  flex           = endswith(var.shape, ".Flex")
  ad             = var.availability_domain != "" ? var.availability_domain : data.oci_identity_availability_domains.ads.availability_domains[0].name
}

data "oci_identity_availability_domains" "ads" {
  compartment_id = var.tenancy_ocid != "" ? var.tenancy_ocid : var.compartment_ocid
}

# The newest Ubuntu 24.04 platform image for the shape (aarch64 for A1),
# not the Minimal variant.
data "oci_core_images" "ubuntu" {
  compartment_id           = var.compartment_ocid
  operating_system         = "Canonical Ubuntu"
  operating_system_version = "24.04"
  shape                    = var.shape
  sort_by                  = "TIMECREATED"
  sort_order               = "DESC"

  filter {
    name   = "display_name"
    values = ["^Canonical-Ubuntu-24\\.04-(aarch64-)?[0-9]{4}\\."]
    regex  = true
  }
}

# A network of its own when no subnet is given: one public subnet, an
# internet gateway for outbound traffic and a security list with no ingress.
resource "oci_core_vcn" "agent" {
  count          = local.create_network ? 1 : 0
  compartment_id = var.compartment_ocid
  display_name   = "${local.name}-vcn"
  cidr_blocks    = ["10.250.0.0/24"]
}

resource "oci_core_internet_gateway" "agent" {
  count          = local.create_network ? 1 : 0
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agent[0].id
  display_name   = "${local.name}-igw"
}

resource "oci_core_route_table" "agent" {
  count          = local.create_network ? 1 : 0
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agent[0].id
  display_name   = "${local.name}-rt"

  route_rules {
    destination       = "0.0.0.0/0"
    destination_type  = "CIDR_BLOCK"
    network_entity_id = oci_core_internet_gateway.agent[0].id
  }
}

resource "oci_core_security_list" "agent" {
  count          = local.create_network ? 1 : 0
  compartment_id = var.compartment_ocid
  vcn_id         = oci_core_vcn.agent[0].id
  display_name   = "${local.name}-outbound-only"

  egress_security_rules {
    destination = "0.0.0.0/0"
    protocol    = "all"
  }
}

resource "oci_core_subnet" "agent" {
  count             = local.create_network ? 1 : 0
  compartment_id    = var.compartment_ocid
  vcn_id            = oci_core_vcn.agent[0].id
  display_name      = "${local.name}-subnet"
  cidr_block        = "10.250.0.0/24"
  route_table_id    = oci_core_route_table.agent[0].id
  security_list_ids = [oci_core_security_list.agent[0].id]
}

resource "oci_core_instance" "agent" {
  availability_domain = local.ad
  compartment_id      = var.compartment_ocid
  display_name        = local.name
  shape               = var.shape

  dynamic "shape_config" {
    for_each = local.flex ? [1] : []
    content {
      ocpus         = 1
      memory_in_gbs = 2
    }
  }

  create_vnic_details {
    subnet_id        = local.subnet_id
    assign_public_ip = var.assign_public_ip
    display_name     = local.name
  }

  source_details {
    source_type = "image"
    source_id   = data.oci_core_images.ubuntu.images[0].id
  }

  instance_options {
    are_legacy_imds_endpoints_disabled = true
  }

  # Runs once, at first boot: the install script installs the agent binary
  # as the observer-agent systemd service. The key is in the instance
  # metadata, readable only inside your tenancy.
  metadata = {
    user_data = base64encode(templatefile("${path.module}/cloud-init.sh.tftpl", {
      agent_key        = var.agent_key
      cloud_server_url = var.cloud_server_url
    }))
  }
}
