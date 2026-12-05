# Resource Manager fills these four from the stack.
variable "tenancy_ocid" {
  type    = string
  default = ""
}

variable "region" {
  type = string
}

variable "compartment_ocid" {
  type        = string
  description = "The compartment the agent and its network are created in."
}

variable "agent_key" {
  type        = string
  sensitive   = true
  description = "From Observer: Agents, Add agent."

  validation {
    condition     = can(regex("^obs_live_[A-Za-z0-9_-]{43}$", var.agent_key))
    error_message = "The agent key starts with obs_live_ (Observer: Agents, Add agent)."
  }
}

variable "cloud_server_url" {
  type        = string
  default     = "https://use.observer"
  description = "Leave as is unless Observer told you otherwise."

  validation {
    condition     = can(regex("^https?://[A-Za-z0-9._~:/?#@!&+,;=%-]+$", var.cloud_server_url))
    error_message = "Use an https:// address."
  }
}

variable "vcn_id" {
  type        = string
  default     = ""
  description = "Only narrows the subnet list in the Resource Manager form."
}

variable "subnet_id" {
  type        = string
  default     = ""
  description = "A subnet in the network of the services the agent should check, with outbound internet access. Empty: create a network for the agent."
}

variable "assign_public_ip" {
  type        = bool
  default     = true
  description = "Needed in a public subnet for outbound traffic. Nothing listens on it. Turn it off in a private subnet with a NAT gateway."
}

variable "shape" {
  type        = string
  default     = "VM.Standard.A1.Flex"
  description = "VM.Standard.A1.Flex (1 OCPU, 2 GB) and VM.Standard.E2.1.Micro fit the Always Free allowance."

  validation {
    condition     = contains(["VM.Standard.A1.Flex", "VM.Standard.E2.1.Micro", "VM.Standard.E5.Flex"], var.shape)
    error_message = "Use VM.Standard.A1.Flex, VM.Standard.E2.1.Micro or VM.Standard.E5.Flex."
  }
}

variable "availability_domain" {
  type        = string
  default     = ""
  description = "Empty: the first availability domain."
}
