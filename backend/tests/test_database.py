"""The other tests use SQLite, so this checks the Postgres driver on its own."""
from sqlalchemy import create_engine


def test_postgres_driver_is_installed():
    # Loads the driver without connecting to anything.
    create_engine("postgresql://user:password@localhost/vault")
