"""add ai_tags so enrichment can be reused across users without sharing edits

Existing rows stay NULL on purpose: there is no way to tell which of their tags
a person typed, so they are only reused for the same user.

Revision ID: a7c3e19d5b42
Revises: f4e4c06481fb
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "a7c3e19d5b42"
down_revision: Union[str, Sequence[str], None] = "f4e4c06481fb"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.add_column("bookmarks", sa.Column("ai_tags", sa.JSON(none_as_null=True), nullable=True))


def downgrade() -> None:
    op.drop_column("bookmarks", "ai_tags")
